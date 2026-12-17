import {
  initialWatchStatus,
  WATCH_BUFFER_REPORT_INTERVAL_MS,
  WATCH_READY_BUFFER_SECONDS,
  type WatchAction,
  type WatchGroup,
  type WatchStatus,
  type WatchSyncInfo,
  watchPosition,
} from "@lumen/contracts";
import { PlaybackUnavailableError, PlaybackUnsupportedError } from "../errors.ts";
import type { PlaybackDiagnosticEvent } from "../playback/PlaybackDiagnostics.ts";
import { type WatchConnection, WatchGroupClient } from "./WatchGroupClient.ts";
import {
  WatchDriftCorrection,
  type WatchPlaybackSample,
  type WatchPlayerState,
  watchSamplePosition,
} from "./WatchSynchronization.ts";

export interface WatchServer extends WatchConnection {
  readonly supportsWatchGroups: boolean;
}

/** What a player holds of its media beyond where it now is. */
export interface PlayerBuffer {
  /** How far it can play on without fetching more; infinite once it holds the rest of the media. */
  readonly aheadSeconds: number;
  /** It is meant to be playing but has stopped, having run out of media. */
  readonly starved: boolean;
  /**
   * It can play on from where it is and has stopped fetching: however little it holds, it will
   * hold no more until it plays.
   */
  readonly settled: boolean;
}

/** The part of a player that watch groups drive. Any platform's player can stand behind it. */
export interface WatchPlayer<Server extends WatchServer> {
  readonly start: (input: {
    readonly server: Server;
    readonly connectionId: string;
    readonly itemId: string;
    readonly startAtSeconds?: number;
    readonly paused?: boolean;
  }) => Promise<unknown>;
  readonly stop: () => Promise<void>;
  readonly getState: () => WatchPlayerState | null;
  readonly sample: (
    sessionId: string,
  ) => WatchPlaybackSample | null | Promise<WatchPlaybackSample | null>;
  readonly recordSynchronization?: (fields: PlaybackDiagnosticEvent["fields"]) => void;
  readonly seek: (sessionId: string, positionSeconds: number) => Promise<unknown>;
  readonly pause: (sessionId: string, paused: boolean) => Promise<unknown>;
  readonly speed: (sessionId: string, speed: number) => Promise<void>;
  readonly buffer: (sessionId: string) => PlayerBuffer | Promise<PlayerBuffer>;
}

const SYNCHRONIZE_INTERVAL_MS = 500;
const MAX_FAILURES = 4;
const RECOVERY_STABILITY_MS = 30_000;
// A group holding for this viewer should hear that its position has buffered without delay.
const READINESS_INTERVAL_MS = 100;

/**
 * Keeps one viewer's player in step with their watch group.
 *
 * Commands flow one way: the group's shared state is applied to the local player. A local player
 * that fails or cannot play the file only reports the problem to its own viewer; nothing here
 * sends the group a pause, seek or stop on the player's behalf. The one thing a player does tell
 * the group is how its buffer stands: that it has run out of media while playing, so the group
 * holds for it, and that it has buffered the position the group holds at, so playback can begin.
 * It also says how much it holds, which the group only shows to its members.
 */
export class WatchPlaybackController<Server extends WatchServer = WatchServer> {
  private client: WatchGroupClient | null = null;
  private connectionId: string | null = null;
  private server: Server | null = null;
  private syncing = false;
  private cancelStart: (() => void) | null = null;
  /** The group changed while it was being applied, and has to be applied again. */
  private resync = false;
  private appliedRevision = -1;
  private appliedGroup: string | null = null;
  /** Playback started by this group, including a request the server may still reject. */
  private startedPlayback = false;
  private playbackError: string | null = null;
  private stoppedAfterFailure = false;
  private retryAt = 0;
  private failures = 0;
  private healthySince: number | null = null;
  private restartSessionId: string | null = null;
  private surfaceReady = false;
  private speed = 1;
  private speedSessionId: string | null = null;
  private speedQueue: Promise<void> = Promise.resolve();
  private readonly correction = new WatchDriftCorrection();
  private correctionSessionId: string | null = null;
  private lastDiagnosticMs = 0;
  /** The last drift measured, on the performance.now() clock. */
  private drift: { readonly seconds: number; readonly atMs: number } | null = null;
  /** Seeks to catch up with the group named, counted from when this viewer joined it. */
  private catchUp = { groupId: null as string | null, seeks: 0 };
  private generation = 0;
  private pendingStop: Promise<void> | null = null;
  private stoppedPlayback: { groupId: string; revision: number } | null = null;
  /** What the group was last told of this viewer's buffer, as `action:groupId:revision`. */
  private reported: string | null = null;
  /** Where the group was holding when its playback was last applied, if it was holding. */
  private heldPosition: number | null = null;
  private readinessTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly bufferTimer: ReturnType<typeof setInterval>;
  /** A report of this viewer's buffer is on its way to the group. */
  private sharingBuffer = false;
  status: WatchStatus = initialWatchStatus();

  constructor(
    private readonly player: WatchPlayer<Server>,
    private readonly onStatus: (status: WatchStatus) => void,
  ) {
    this.timer = setInterval(() => void this.synchronize(), SYNCHRONIZE_INTERVAL_MS);
    this.bufferTimer = setInterval(() => void this.shareBuffer(), WATCH_BUFFER_REPORT_INTERVAL_MS);
  }

  connect(server: Server, connectionId: string): void {
    if (this.connectionId === connectionId && this.server === server && this.client !== null)
      return;
    this.disconnect();
    if (!server.supportsWatchGroups) {
      this.status = { ...initialWatchStatus(), connection: "unavailable" };
      this.onStatus(this.status);
      return;
    }
    this.server = server;
    this.connectionId = connectionId;
    const onStatus = (status: WatchStatus): void => {
      if (
        status.group?.id !== this.status.group?.id ||
        status.group?.playback?.itemId !== this.status.group?.playback?.itemId
      )
        this.cancelStart?.();
      if (status.group?.id !== this.status.group?.id) this.reported = null;
      const released =
        status.group?.id === this.status.group?.id &&
        this.status.group?.playback?.waitingFor !== undefined &&
        status.group?.playback?.paused === false &&
        status.group.playback.itemId === this.status.group.playback.itemId &&
        status.group.playback.positionSeconds === this.status.group.playback.positionSeconds;
      if (
        status.connection === "connected" &&
        (this.status.connection !== "connected" ||
          (status.group?.revision !== this.status.group?.revision && !released))
      ) {
        this.retryAt = 0;
        this.failures = 0;
      }
      if (
        status.group?.id !== this.status.group?.id ||
        (status.group?.revision !== this.status.group?.revision && !released) ||
        status.group?.playback?.itemId !== this.status.group?.playback?.itemId
      )
        this.playbackError = null;
      const reset =
        status.connection !== "connected" ||
        status.group?.id !== this.status.group?.id ||
        status.group?.revision !== this.status.group?.revision;
      this.status = { ...status, error: status.error ?? this.playbackError };
      if (reset) void this.resetSpeed().catch(() => undefined);
      this.onStatus(this.status);
      void this.synchronize();
    };
    this.client = new WatchGroupClient(server, onStatus, true);
    this.client.connect();
  }

  disconnect(): void {
    this.generation += 1;
    this.cancelStart?.();
    this.correction.reset();
    this.pendingStop = null;
    this.stoppedPlayback = null;
    this.reported = null;
    clearTimeout(this.readinessTimer);
    const client = this.client;
    this.client = null;
    this.server = null;
    this.connectionId = null;
    client?.close();
    this.playbackError = null;
    this.restartSessionId = null;
    this.healthySince = null;
    this.stoppedAfterFailure = false;
    this.appliedGroup = null;
    this.startedPlayback = false;
    this.appliedRevision = -1;
    this.heldPosition = null;
    this.retryAt = 0;
    this.failures = 0;
    void this.resetSpeed().catch(() => undefined);
  }

  close(): void {
    clearInterval(this.timer);
    clearInterval(this.bufferTimer);
    this.disconnect();
  }

  async action(action: WatchAction): Promise<void> {
    const client = this.client;
    if (client === null) throw new Error("Connect to watch groups first");
    await client.action(action);
    if (this.client !== client) return;
    if (action.type === "join" || action.type === "create") {
      this.catchUp = { groupId: null, seeks: 0 };
      this.stoppedPlayback = null;
      this.stoppedAfterFailure = false;
      void this.synchronize();
    }
    if (action.type === "leave") await this.resetSpeed();
    if (action.type === "create") {
      const state = this.player.getState();
      if (state !== null) {
        await client.action({
          type: "play",
          itemId: state.itemId,
          positionSeconds: state.positionSeconds,
        });
        if (state.paused)
          await client.action({
            type: "pause",
            itemId: state.itemId,
            paused: true,
            positionSeconds: state.positionSeconds,
          });
      }
    }
  }

  async stop(): Promise<void> {
    this.generation += 1;
    this.cancelStart?.();
    this.correction.reset();
    const client = this.client;
    const group = this.status.group;
    // A viewer whose own player failed is only giving up locally. Everyone else is still
    // watching, so the group is not asked to stop. Keep that decision through repeated route
    // cleanup, even across group revisions, until local playback succeeds or membership changes.
    this.stoppedAfterFailure ||= this.playbackError !== null;
    const localOnly = this.stoppedAfterFailure || this.stoppedHere(group);
    const playback = localOnly ? null : group?.playback;
    if (this.pendingStop === null && group?.playback != null)
      this.stoppedPlayback = { groupId: group.id, revision: group.revision };
    this.playbackError = null;
    this.retryAt = 0;
    this.failures = 0;
    if (client?.rejoining) {
      this.disconnect();
    } else if (client !== null && playback != null && this.pendingStop === null) {
      // The group shows the stop the moment it is sent, so it is sent only once this stop is
      // recorded as under way and nothing tries to apply that state to the player meanwhile.
      const pending = Promise.resolve()
        .then(() => client.action({ type: "stop", itemId: playback.itemId }))
        .catch(() => {
          if (this.client !== client) return;
          if (client.rejoining || this.status.connection !== "connected") this.disconnect();
          else {
            const group = this.status.group;
            if (group?.playback != null)
              this.stoppedPlayback = { groupId: group.id, revision: group.revision };
          }
        })
        .finally(() => {
          if (this.pendingStop !== pending) return;
          this.pendingStop = null;
          void this.synchronize();
        });
      this.pendingStop = pending;
    }
    void this.resetSpeed().catch(() => undefined);
    await this.player.stop();
  }

  retry(): void {
    if (this.playbackError !== null) {
      this.generation += 1;
      this.restartSessionId = this.player.getState()?.sessionId ?? null;
    }
    this.healthySince = null;
    this.retryAt = 0;
    this.failures = 0;
    void this.synchronize();
  }

  /** Reconnects the watch socket after the server's active route changes. */
  reconnect(): void {
    this.client?.reconnect();
  }

  /**
   * The local player stopped working on its own, after the group's playback had been applied.
   * Until this is recorded the failure looks like the viewer choosing to stop, and stopping
   * would be passed on to the whole group.
   */
  playerFailed(cause: unknown): void {
    // A dying player can reject a command before reporting its terminal failure. The rejected
    // command already scheduled recovery; a failure during the next attempt counts again.
    if (this.playbackError !== null && !this.syncing && Date.now() < this.retryAt) return;
    if (this.status.group?.playback != null) this.recordFailure(cause);
  }

  private recordFailure(cause: unknown): void {
    this.correction.reset();
    void this.resetSpeed().catch(() => undefined);
    this.healthySince = null;
    this.failures += 1;
    if (cause instanceof PlaybackUnavailableError)
      this.restartSessionId = this.player.getState()?.sessionId ?? null;
    // A file this device cannot play will not start working on its own: wait for the group
    // to move on, or for the viewer to ask again.
    this.retryAt =
      cause instanceof PlaybackUnsupportedError || this.failures >= MAX_FAILURES
        ? Number.POSITIVE_INFINITY
        : Date.now() + Math.min(10_000, 1000 * 2 ** (this.failures - 1));
    this.playbackError = cause instanceof Error ? cause.message : "Could not synchronize playback";
    if (this.failures >= MAX_FAILURES)
      this.playbackError = "Playback could not recover. Retry playback to try again.";
    this.status = { ...this.status, error: this.playbackError };
    this.onStatus(this.status);
  }

  /** Call after the device slept or lost its network, to reconnect and catch up immediately. */
  resume(): void {
    this.generation += 1;
    void this.resetSpeed().catch(() => undefined);
    this.client?.resume();
    this.retry();
  }

  setSurfaceReady(ready: boolean): void {
    this.surfaceReady = ready;
    if (!ready) {
      this.generation += 1;
      void this.resetSpeed().catch(() => undefined);
    }
    if (ready) void this.synchronize();
  }

  /** How this viewer's player keeps up with the group; null outside one. */
  syncInfo(): WatchSyncInfo | null {
    const { group, connection, memberId } = this.status;
    if (!this.grouped) return null;
    const playback = group?.playback ?? null;
    const holding = playback?.waitingFor;
    const names = new Map(group?.members.map((member) => [member.id, member.displayName]));
    const timing = this.client?.timing;
    const drift = this.drift;
    return {
      connection,
      state:
        playback === null
          ? "idle"
          : holding !== undefined
            ? "holding"
            : playback.paused
              ? "paused"
              : "playing",
      waitingFor: (holding ?? []).map((id) =>
        id === memberId ? null : (names.get(id) ?? "Someone"),
      ),
      // One correction is decided every half second; an older measurement no longer holds.
      driftSeconds:
        drift !== null && performance.now() - drift.atMs <= 2 * SYNCHRONIZE_INTERVAL_MS
          ? drift.seconds
          : null,
      speed: this.speed,
      catchUpSeeks: group !== null && this.catchUp.groupId === group.id ? this.catchUp.seeks : 0,
      roundTripMs: timing?.roundTripMs ?? null,
      bestRoundTripMs: timing?.bestRoundTripMs ?? null,
      clockOffsetMs: timing?.clockOffsetMs ?? null,
    };
  }

  private countCatchUp(groupId: string): void {
    this.catchUp =
      this.catchUp.groupId === groupId
        ? { groupId, seeks: this.catchUp.seeks + 1 }
        : { groupId, seeks: 1 };
  }

  get grouped(): boolean {
    return this.status.group !== null || this.client?.rejoining === true;
  }

  /** This viewer already stopped the group's playback, as it stands, on this device. */
  private stoppedHere(group: WatchStatus["group"]): boolean {
    return (
      group != null &&
      this.stoppedPlayback?.groupId === group.id &&
      group.revision <= this.stoppedPlayback.revision
    );
  }

  /** The group is holding its playback until this viewer, among others, has buffered it. */
  private awaited(group: WatchGroup): boolean {
    const memberId = this.status.memberId;
    return memberId !== null && group.playback?.waitingFor?.includes(memberId) === true;
  }

  /** Tells the group, once for each of its revisions, how this viewer's buffer stands. */
  private report(client: WatchGroupClient, group: WatchGroup, type: "ready" | "buffering"): void {
    const reported = `${type}:${group.id}:${group.revision}`;
    if (this.reported === reported) return;
    this.reported = reported;
    void client.action({ type, revision: group.revision }).catch(() => {
      if (this.reported === reported) this.reported = null;
    });
  }

  /**
   * Tells a group that is holding for this viewer to stop waiting: either its position has
   * buffered here, or this device is not going to play it.
   */
  private reportReady(client: WatchGroupClient, group: WatchGroup): void {
    if (this.awaited(group)) this.report(client, group, "ready");
  }

  /**
   * Whether the player holds enough beyond where it is for the group to play on from there, or
   * as much as it is going to hold while it waits.
   */
  private async buffered(sessionId: string): Promise<boolean> {
    const buffer = await this.player.buffer(sessionId);
    return buffer.aheadSeconds >= WATCH_READY_BUFFER_SECONDS || buffer.settled;
  }

  /** Tells the group how much of what it has on this viewer's player holds, for members to see. */
  private async shareBuffer(): Promise<void> {
    const client = this.client;
    const state = this.player.getState();
    if (
      this.sharingBuffer ||
      client === null ||
      !client.sharesBuffers ||
      state === null ||
      this.status.connection !== "connected" ||
      this.status.group?.playback?.itemId !== state.itemId
    )
      return;
    this.sharingBuffer = true;
    try {
      const buffer = await this.player.buffer(state.sessionId);
      if (this.client !== client) return;
      const toEnd = buffer.aheadSeconds === Number.POSITIVE_INFINITY;
      // A player holding the rest of the media holds what is left to play of it.
      const aheadSeconds = toEnd
        ? (state.durationSeconds ?? Number.NaN) - state.positionSeconds
        : buffer.aheadSeconds;
      // Without a duration there is no saying how much the rest comes to.
      if (!Number.isFinite(aheadSeconds)) return;
      await client.action({
        type: "buffer",
        itemId: state.itemId,
        // Whole seconds are all a member is shown, and say the same thing for longer.
        aheadSeconds: Math.floor(Math.min(604800, Math.max(0, aheadSeconds))),
        toEnd,
      });
    } catch {
      // The next report stands in for one the player or the connection could not make.
    } finally {
      this.sharingBuffer = false;
    }
  }

  private checkReadinessSoon(): void {
    clearTimeout(this.readinessTimer);
    this.readinessTimer = setTimeout(() => void this.synchronize(), READINESS_INTERVAL_MS);
  }

  private resetSpeed(valid: () => boolean = () => true): Promise<void> {
    this.correction.reset();
    return this.setSpeed(1, valid);
  }

  private setSpeed(speed: number, valid: () => boolean = () => true): Promise<void> {
    const sessionId = this.player.getState()?.sessionId;
    const operation = this.speedQueue
      .catch(() => undefined)
      .then(async () => {
        if (!valid() || sessionId === undefined || this.player.getState()?.sessionId !== sessionId)
          return;
        if (speed === this.speed && sessionId === this.speedSessionId) return;
        this.speedSessionId = null;
        await this.player.speed(sessionId, speed);
        if (this.player.getState()?.sessionId !== sessionId) return;
        this.speed = speed;
        this.speedSessionId = sessionId;
        this.player.recordSynchronization?.({ speed, event: "speed_applied" });
      });
    this.speedQueue = operation;
    return operation;
  }

  private async synchronize(): Promise<void> {
    if (this.syncing) {
      this.resync = true;
      return;
    }
    if (this.pendingStop !== null) return;
    const client = this.client;
    const group = this.status.group;
    const generation = this.generation;
    let sessionId: string | null = null;
    // The same playback may arrive again with other members or a shorter wait; that is no
    // reason to abandon applying it.
    const current = (): boolean =>
      (sessionId === null || this.player.getState()?.sessionId === sessionId) &&
      this.generation === generation &&
      this.client === client &&
      this.status.group?.id === group?.id &&
      this.status.group?.revision === group?.revision &&
      this.status.group?.playback?.itemId === group?.playback?.itemId &&
      this.status.connection === "connected";
    if (
      client === null ||
      this.server === null ||
      this.connectionId === null ||
      group === null ||
      this.status.connection !== "connected"
    ) {
      await this.resetSpeed().catch(() => undefined);
      return;
    }
    if (this.stoppedHere(group)) {
      await this.resetSpeed().catch(() => undefined);
      this.reportReady(client, group);
      return;
    }
    if (this.stoppedPlayback?.groupId === group.id) this.stoppedPlayback = null;
    if (this.appliedGroup === group.id && Date.now() < this.retryAt) {
      // The group should not wait on a player that is failing here.
      this.reportReady(client, group);
      return;
    }
    this.syncing = true;
    let failuresBefore = this.failures;
    try {
      if (this.appliedGroup !== group.id) {
        this.correction.reset();
        await this.resetSpeed();
        if (!current()) return;
        this.appliedGroup = group.id;
        this.startedPlayback = false;
        this.appliedRevision = -1;
        this.heldPosition = null;
        this.retryAt = 0;
        this.failures = 0;
        failuresBefore = 0;
      }
      const playback = group.playback;
      let state = this.player.getState();
      if (playback === null) {
        await this.resetSpeed();
        if (!current()) return;
        // A freshly created empty group doesn't interrupt the creator's current video.
        if ((group.revision > 0 || this.startedPlayback) && state !== null)
          await this.player.stop();
        if (!current()) return;
        this.appliedRevision = group.revision;
        return;
      }
      if (!this.surfaceReady) {
        await this.resetSpeed(current);
        return;
      }
      if (state !== null && state.sessionId === this.restartSessionId) {
        await this.player.stop();
        if (!current()) return;
        this.restartSessionId = null;
        this.appliedRevision = -1;
        state = null;
      }
      if (state === null || state.itemId !== playback.itemId) {
        this.startedPlayback = true;
        const cancelled = new Promise<never>((_resolve, reject) => {
          this.cancelStart = () => {
            void this.player.stop().catch(() => undefined);
            reject(new Error("Playback request was cancelled"));
          };
        });
        try {
          await Promise.race([
            this.player.start({
              server: this.server,
              connectionId: this.connectionId,
              itemId: playback.itemId,
              startAtSeconds: watchPosition(playback, client.serverNow),
              paused: true,
            }),
            cancelled,
          ]);
        } finally {
          this.cancelStart = null;
        }
        this.correction.reset();
        if (
          this.generation !== generation ||
          this.client !== client ||
          this.status.group?.id !== group.id
        ) {
          await this.player.stop();
          return;
        }
        if (!current()) return;
        state = this.player.getState();
      }
      if (state === null) return;
      sessionId = state.sessionId;
      if (this.correctionSessionId !== sessionId) {
        this.correction.reset();
        this.correctionSessionId = sessionId;
        await this.resetSpeed(current);
        if (!current()) return;
      }
      const awaited = this.awaited(group);
      if (awaited && this.appliedRevision === group.revision) {
        const buffered = await this.buffered(state.sessionId);
        // The answer is about this group as it stood; it must not release whatever replaced it.
        if (!current()) return;
        if (!buffered) {
          // Still buffering the position the group holds at; another seek would start that over.
          await this.resetSpeed(current);
          this.checkReadinessSoon();
          return;
        }
        // The player was put at the held position when this revision was applied, and holds
        // enough to play on from it. Measuring drift below is a refinement the group does not
        // wait for: a player too busy to be measured is still ready.
        this.reportReady(client, group);
      }
      if (
        !playback.paused &&
        this.appliedRevision === group.revision &&
        client.waitsForBuffering &&
        (await this.player.buffer(state.sessionId)).starved
      ) {
        // Chasing the group's clock would only move this player further from what it holds.
        // The group stops for it instead, and plays on once it has buffered enough.
        await this.resetSpeed(current);
        if (current()) this.report(client, group, "buffering");
        return;
      }
      if (!current()) return;
      const revisionChanged = this.appliedRevision !== group.revision;
      // A held group starts from where the player waits; seeking there would load it again.
      const released = !playback.paused && this.heldPosition === playback.positionSeconds;
      let target = Math.min(
        watchPosition(playback, client.serverNow),
        state.durationSeconds ?? Infinity,
      );
      let correction: { seek: number | null; speed: number };
      if (revisionChanged) {
        // Explicit actions do not wait for a drift measurement, even when IPC is under load.
        this.correction.reset();
        // A paused decoder may already be at this exact position after startup or a hold.
        // Seeking a streaming conversion there discards everything it just buffered.
        const inPlace = state.paused && state.positionSeconds === target;
        correction = { seek: released || inPlace ? null : target, speed: 1 };
        this.player.recordSynchronization?.({
          event: "group_action",
          seek: correction.seek !== null,
          paused: playback.paused,
          chosenSpeed: 1,
        });
      } else {
        // Buffer IPC can take time. Measure afterwards and compare both clocks at one instant.
        const sample = await this.player.sample(state.sessionId);
        if (!current()) return;
        const nowMs = performance.now();
        const position = sample === null ? null : watchSamplePosition(sample, nowMs);
        if (sample === null || sample.sessionId !== state.sessionId || position === null) {
          if (nowMs - this.lastDiagnosticMs >= 1000) {
            this.player.recordSynchronization?.({ event: "sample_unavailable" });
            this.lastDiagnosticMs = nowMs;
          }
          await this.resetSpeed(current);
          return;
        }
        state = sample;
        // Calling play on an ended media element restarts it from the beginning.
        if (sample.ended && !playback.paused) {
          await this.resetSpeed(current);
          return;
        }
        if (!sample.advancing) this.correction.reset();
        target = Math.min(
          watchPosition(playback, client.serverNow),
          state.durationSeconds ?? Infinity,
        );
        correction =
          !playback.paused && !sample.advancing
            ? { seek: null, speed: 1 }
            : this.correction.update(position, target, playback.paused, nowMs);
        this.drift = { seconds: target - position, atMs: nowMs };
        if (correction.seek !== null) this.countCatchUp(group.id);
        if (
          nowMs - this.lastDiagnosticMs >= 1000 ||
          correction.seek !== null ||
          correction.speed !== this.speed
        ) {
          this.player.recordSynchronization?.({
            event: "drift_sample",
            driftSeconds: target - position,
            sampleAgeMs: nowMs - sample.sampledAtMs,
            measuredSpeed: sample.speed,
            chosenSpeed: correction.speed,
            advancing: sample.advancing,
            seek: correction.seek !== null,
          });
          this.lastDiagnosticMs = nowMs;
        }
      }
      const reposition = correction.seek !== null;
      const applyPause = revisionChanged || state.paused !== playback.paused;
      // Seeking can replace the decoder. It must start paused at a hold, never play past it.
      if (applyPause && playback.paused) {
        await this.player.pause(state.sessionId, true);
        if (!current()) return;
      }
      if (reposition) {
        this.correction.reset();
        await this.player.seek(state.sessionId, target);
      }
      if (!current()) return;
      await this.setSpeed(reposition ? 1 : correction.speed, current);
      if (!current()) return;
      if (applyPause && !playback.paused) await this.player.pause(state.sessionId, false);
      if (!current()) return;
      this.appliedRevision = group.revision;
      this.heldPosition = playback.waitingFor === undefined ? null : playback.positionSeconds;
      this.healthySince ??= Date.now();
      if (Date.now() - this.healthySince >= RECOVERY_STABILITY_MS) this.failures = 0;
      this.playbackError = null;
      this.stoppedAfterFailure = false;
      if (this.status.error !== null) {
        this.status = { ...this.status, error: null };
        this.onStatus(this.status);
      }
      // Only a player that was just moved has its buffer to look at again.
      if (!awaited || !(revisionChanged || reposition)) return;
      const buffered = await this.buffered(state.sessionId);
      // The answer is about this group as it stood; it must not release whatever replaced it.
      if (!current()) return;
      if (buffered) this.reportReady(client, group);
      else this.checkReadinessSoon();
    } catch (cause) {
      if (current() && this.failures === failuresBefore) this.recordFailure(cause);
    } finally {
      if (!current()) await this.resetSpeed().catch(() => undefined);
      this.syncing = false;
      if (this.resync) {
        this.resync = false;
        void this.synchronize();
      }
    }
  }
}
