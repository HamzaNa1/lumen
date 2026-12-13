import { EventEmitter } from "node:events";

import {
  conversionStart,
  describePlayback,
  measuredSize,
  mediaBufferSettled,
  PlaybackDiagnostics,
  PlaybackSessionReporter,
  PlaybackUnavailableError,
  type PlayerBuffer,
  type PlayerPlaybackInfo,
  ThroughputEstimator,
  TrackSelectionController,
  type WatchPlaybackSample,
  type WatchPlayer,
} from "@lumen/client";
import {
  type AudioOutput,
  DEFAULT_TRACK_PREFERENCES,
  type FrameStep,
  isWatchCompleted,
  type MediaCommand,
  type PlayerSession,
  type PlayerState,
  type TrackKind,
} from "@lumen/contracts";
import { powerSaveBlocker } from "electron";
import type { ServerClient } from "../api/ServerClient";
import { ignoreFailure } from "../failures";
import { mediaSpecOf } from "../media-store/MediaFile";
import type { MediaStore } from "../media-store/MediaStore";
import { AudioSettingsStore } from "./AudioSettingsStore";
import { DesktopMediaSource, type HeldMedia, openHeldMedia } from "./DesktopMediaSource";
import {
  MediaDecodeFailure,
  type MediaElement,
  MediaLoadCancelled,
  MediaOutsideBuffer,
} from "./MediaElement";
import { MediaPreload } from "./MediaPreload";
import type { PlaybackBridge } from "./PlaybackBridge";
import type { PlaybackClient } from "./PlaybackClient";
export interface PlayerControllerOptions {
  readonly bridge: PlaybackBridge;
  readonly element: MediaElement;
  readonly onState: (state: PlayerState | null) => void;
  /** Where the viewer's volumes and audio output are kept; forgotten on exit when omitted. */
  readonly audioSettings?: AudioSettingsStore;
  /** Keeps the bytes of what plays; without it every stream is proxied as it arrives. */
  readonly store?: MediaStore;
  /** Told what plays and how far it has got, on the reporting cadence. */
  readonly onProgress?: (playback: {
    readonly connectionId: string;
    readonly state: PlayerState;
  }) => void;
}

interface ActiveSession {
  readonly session: PlayerSession;
  readonly client: PlaybackClient;
  readonly connectionId: string;
  readonly media: DesktopMediaSource;
  readonly reporter: PlaybackSessionReporter;
  recovering: boolean;
  selection: TrackSelectionController | null;
  motionRevision: number;
  pendingMotion: number;
  stopping: Promise<void> | null;
  /** Whether the item after this one has been asked for, which happens once per session. */
  preloadAsked: boolean;
}

export class PlayerController extends EventEmitter {
  private readonly bridge: PlaybackBridge;
  private readonly element: MediaElement;
  private readonly onState: (state: PlayerState | null) => void;
  private readonly audioSettings: AudioSettingsStore;
  private readonly store: MediaStore | undefined;
  private readonly preload: MediaPreload | null;
  private readonly onProgress: PlayerControllerOptions["onProgress"];
  private active: ActiveSession | null = null;

  private state: PlayerState | null = null;
  private refreshing: ActiveSession | null = null;
  private startGeneration = 0;
  private stopping: Promise<void> | null = null;
  private diagnostics = new PlaybackDiagnostics();
  private diagnosticsItemId: string | null = null;
  private starved = false;
  private lastBufferSampleMs = 0;
  private displaySleepBlocker: number | null = null;
  /** The connection to each server as measured, kept from one playback to the next. */
  private readonly estimators = new Map<string, ThroughputEstimator>();

  constructor(options: PlayerControllerOptions) {
    super();
    this.bridge = options.bridge;
    this.element = options.element;
    this.onState = options.onState;
    this.audioSettings = options.audioSettings ?? AudioSettingsStore.inMemory();
    this.store = options.store;
    this.preload =
      options.store === undefined
        ? null
        : new MediaPreload(options.store.geometry.chunkBytes, options.store.fetchImpl);
    this.onProgress = options.onProgress;
  }

  async start(input: {
    readonly client: PlaybackClient;
    readonly connectionId: string;
    readonly itemId: string;
    /** Resume point; playback starts from the beginning when omitted. */
    readonly startAtSeconds?: number;
    readonly paused?: boolean;
  }): Promise<PlayerSession> {
    const generation = ++this.startGeneration;
    const diagnostics =
      this.diagnosticsItemId === input.itemId ? this.diagnostics : new PlaybackDiagnostics();
    diagnostics.record("playback_requested", {});
    const replacing = this.state !== null;
    const stopping = this.stopActive(replacing);
    const startingSession = replacing
      ? input.client.startPlayback(input.itemId).then(
          (value) => ({ ok: true as const, value }),
          (cause: unknown) => ({ ok: false as const, cause }),
        )
      : null;
    await stopping;
    let sessionReporter: PlaybackSessionReporter | null = null;
    let media: DesktopMediaSource | null = null;
    let held: Promise<HeldMedia | null> | null = null;
    let startedActive: ActiveSession | null = null;
    const startAtSeconds =
      input.startAtSeconds !== undefined &&
      Number.isFinite(input.startAtSeconds) &&
      input.startAtSeconds > 0
        ? input.startAtSeconds
        : 0;
    try {
      if (generation !== this.startGeneration) {
        if (startingSession !== null) {
          void startingSession.then((result) => {
            if (result.ok)
              void new PlaybackSessionReporter(
                input.client,
                result.value.sessionId,
                () => undefined,
              ).end();
          });
        }
        throw new Error("Playback was cancelled");
      }
      this.diagnosticsItemId = input.itemId;
      this.diagnostics = diagnostics;
      diagnostics.record("playback_start", {});
      let session: PlayerSession;
      if (startingSession !== null) {
        const result = await startingSession;
        if (!result.ok) throw result.cause;
        session = result.value;
      } else {
        session = await input.client.startPlayback(input.itemId);
      }
      diagnostics.record("session_started", {});
      const reporter = new PlaybackSessionReporter(input.client, session.sessionId, (cause) =>
        this.emitError(cause),
      );
      sessionReporter = reporter;
      if (generation !== this.startGeneration) throw new Error("Playback was cancelled");
      if (this.store !== undefined) {
        held = openHeldMedia({
          store: this.store,
          client: input.client,
          session,
          diagnostics,
          startAtSeconds,
          takePreload: (spec) => this.preload?.take(spec) ?? null,
        });
        // A file that failed to open is reported by the load that awaits it.
        held.catch(ignoreFailure);
      }
      diagnostics.record("player_ready", { replacing });
      const { audioOutput } = this.audioSettings.current;
      const { volume, muted } = this.audioSettings.volumeFor(session.titleId ?? null);
      const estimator = this.estimators.get(input.client.serverOrigin) ?? new ThroughputEstimator();
      this.estimators.set(input.client.serverOrigin, estimator);
      media = new DesktopMediaSource({
        estimator,
        element: this.element,
        volume,
        muted,
        audioOutput,
        bridge: this.bridge,
        client: input.client,
        session,
        connectionId: input.connectionId,
        diagnostics,
        active: () => this.active?.session === session,
        ...(held === null ? {} : { held }),
        ...(this.store === undefined ? {} : { fetchImpl: this.store.fetchImpl }),
      });
      const onMediaFailure = (cause: Error) => {
        if (active.media.loading || active.recovering || this.active !== active) return;
        if (active.media.transcoded && this.state?.paused) {
          active.media.suspend();
          return;
        }
        if (
          cause instanceof MediaDecodeFailure &&
          !active.media.transcoded &&
          this.state !== null
        ) {
          void this.recover(active).catch((error) => {
            if (!(error instanceof MediaLoadCancelled)) this.failActive(active, error);
          });
        } else this.failActive(active, cause);
      };
      const active: ActiveSession = {
        session,
        client: input.client,
        connectionId: input.connectionId,
        media,
        reporter,
        recovering: false,
        selection: null,
        motionRevision: 0,
        pendingMotion: 0,
        stopping: null,
        preloadAsked: false,
      };
      startedActive = active;
      this.active = active;
      this.element.onFailure = onMediaFailure;
      active.media.paused = input.paused ?? false;
      await active.media.start(startAtSeconds);
      // Whatever was preloaded and not taken was for another item.
      this.preload?.drop();
      if (generation !== this.startGeneration) throw new Error("Playback was cancelled");
      const streams = active.media.streams;
      diagnostics.record("playback_ready", {});
      this.state = this.withQuality(
        {
          sessionId: session.sessionId,
          itemId: session.itemId,
          paused: input.paused ?? false,
          positionSeconds: startAtSeconds,
          durationSeconds: session.durationSeconds,
          bufferedRanges: [],
          volume,
          muted,
          ended: false,
          streams,
          selectedAudioStreamId: active.media.audioId,
          selectedSubtitleStreamId: active.media.subtitleId,
          audioOutput,
          trackPreferences: session.trackMemory?.preferences ?? DEFAULT_TRACK_PREFERENCES,
          ...(session.chapters === undefined ? {} : { chapters: session.chapters }),
        },
        active,
      );
      active.selection = new TrackSelectionController({
        sourceId: session.sourceId,
        ...(session.trackMemory === undefined ? {} : { memory: session.trackMemory }),
        get streams() {
          return active.media.streams;
        },
        assertActive: () => {
          if (this.active !== active) throw new Error("Playback session is not active");
        },
        apply: (kind, streamId) => this.applyTrack(active, kind, streamId),
        save: (choice) => active.client.saveTrackChoice(session.sessionId, choice),
        onError: (trackMemoryError) => {
          this.state = { ...this.requireState(), trackMemoryError };
          this.publish();
        },
        onPreferences: (trackPreferences) => {
          this.state = { ...this.requireState(), trackPreferences };
          this.publish();
        },
      });
      this.publish();
      return this.sanitized(session);
    } catch (cause) {
      if (generation === this.startGeneration) this.preload?.drop();

      diagnostics.record(
        generation === this.startGeneration ? "playback_failure" : "playback_cancelled",
        { stage: "startup" },
      );
      if (startedActive !== null) {
        if (this.active === startedActive) await this.stopActive();
        else await startedActive.stopping;
      } else {
        if (media === null) void held?.then((opened) => opened?.release(), ignoreFailure);
        media?.close();
        await sessionReporter?.end();
      }
      throw cause;
    }
  }

  async pause(sessionId: string, paused: boolean): Promise<PlayerState> {
    const active = this.requireActive(sessionId);
    const { media } = active;
    const previous = this.requireState();
    const replay = previous.ended && !paused;
    media.paused = paused;
    const requested = {
      ...previous,
      ...(replay ? { positionSeconds: 0, ended: false } : {}),
      paused,
      buffering: !paused && (media.loading || media.interrupted || previous.buffering === true),
    };
    this.state = requested;
    this.publish();
    if (media.loading || (media.interrupted && paused)) return requested;
    try {
      if (media.interrupted || (replay && media.streaming))
        await this.reloadMedia(active, requested.positionSeconds);
      else await this.motion(active, { kind: "pause", paused });
    } catch (cause) {
      if (this.active === active && this.state === requested) {
        media.paused = previous.paused;
        this.state = previous;
        this.publish();
      }
      if (!(cause instanceof MediaLoadCancelled)) this.emitError(cause);
      throw cause;
    }
    this.assertActive(sessionId);
    if (paused && this.state === requested) {
      const state = await this.samplePosition(active, requested);
      if (this.active === active && media.paused && !media.loading)
        void active.reporter.saveProgress(state);
    }
    this.assertActive(sessionId);
    return this.requireState();
  }

  async seek(sessionId: string, positionSeconds: number): Promise<PlayerState> {
    const active = this.requireActive(sessionId);
    if (!Number.isFinite(positionSeconds) || positionSeconds < 0)
      throw new Error("Invalid position");
    this.state = { ...this.requireState(), positionSeconds, ended: false };
    const { media } = active;
    this.publish();
    if (media.streaming || media.loading) {
      try {
        // A group pause also aligns the playhead. Keep the current frame and decoder whenever possible.
        if (media.ready && positionSeconds >= media.offset) {
          try {
            await this.motion(active, {
              kind: "seek",
              position: positionSeconds - media.offset,
              bufferedOnly: true,
            });
            return this.requireState();
          } catch (cause) {
            if (!(cause instanceof MediaOutsideBuffer)) throw cause;
            this.assertActive(sessionId);
            if (this.requireState().positionSeconds !== positionSeconds) return this.requireState();
          }
        }
        await this.reloadMedia(
          active,
          conversionStart(positionSeconds, active.session.durationSeconds),
        );
      } catch (cause) {
        if (!(cause instanceof MediaLoadCancelled)) throw cause;
      }
    } else {
      media.adaptive?.setPosition(positionSeconds);
      await this.motion(active, { kind: "seek", position: positionSeconds });
    }
    this.assertActive(sessionId);
    this.publish();
    return this.requireState();
  }

  async frameStep(sessionId: string, step: FrameStep): Promise<PlayerState> {
    const active = this.requireActive(sessionId);
    const state = this.requireState();
    if (!active.media.ready || !state.paused) return state;
    const fps = active.media.info?.frameRate ?? active.media.measuredFrameRate ?? 24;
    // Chromium truncates currentTime to microseconds. Restore that fraction on each step
    // so stepping back to the first buffered frame doesn't restart the conversion.
    const elapsed = state.positionSeconds - active.media.offset;
    const frame = Math.round(elapsed * fps);
    const target =
      Math.abs(elapsed - frame / fps) < 1e-6
        ? active.media.offset + (frame + step) / fps
        : state.positionSeconds + step / fps;
    return this.seek(sessionId, Math.max(0, Math.min(state.durationSeconds ?? Infinity, target)));
  }

  // A slow sample must not block a watch group change behind the current buffer check.
  private watchSample(active: ActiveSession) {
    return this.element.request({ kind: "sample" }, 100).catch((cause) => {
      if (cause instanceof PlaybackUnavailableError && this.active === active) throw cause;
      return null;
    });
  }

  async buffer(sessionId: string): Promise<PlayerBuffer> {
    const active = this.requireActive(sessionId);
    const empty = { aheadSeconds: 0, starved: false, settled: false };
    if (active.media.interrupted) throw new PlaybackUnavailableError();
    if (!active.media.ready || active.pendingMotion > 0) return empty;
    const revision = active.motionRevision;
    const sample = await this.watchSample(active);
    if (
      !sample ||
      sample.seeking ||
      this.active !== active ||
      !active.media.ready ||
      revision !== active.motionRevision
    )
      return empty;
    const range = sample.ranges.find(
      (r) => r.startSeconds <= sample.position && r.endSeconds >= sample.position,
    );
    const aheadSeconds =
      active.media.adaptive?.bufferAheadSeconds ??
      (range?.endSeconds ?? sample.position) - sample.position;
    // A fragmented MP4 can report just the duration of the fragments received so far.
    const duration = active.media.streaming ? active.session.durationSeconds : sample.duration;
    const position = sample.position + active.media.offset;
    const toEnd = sample.ended || (duration !== null && position + aheadSeconds >= duration - 0.1);
    return {
      aheadSeconds: toEnd ? Infinity : aheadSeconds,
      starved: sample.starved && !sample.paused && !toEnd,
      settled: mediaBufferSettled(sample) || toEnd,
    };
  }

  async speed(sessionId: string, speed: number): Promise<void> {
    const active = this.requireActive(sessionId);
    if (!Number.isFinite(speed) || speed < 0.9 || speed > 1.1)
      throw new Error("Invalid playback speed");
    active.media.speed = speed;
    await this.motion(active, { kind: "speed", speed });
  }

  volume(sessionId: string, volume: number, muted = false): PlayerState {
    const active = this.requireActive(sessionId);
    const bounded = Math.max(0, Math.min(100, Math.round(volume)));
    active.media.volume = bounded;
    active.media.muted = muted;
    void this.element
      .request({ kind: "volume", volume: bounded, muted })
      .catch((cause: unknown) => this.emitError(cause));
    this.audioSettings.rememberVolume(active.session.titleId ?? null, { volume: bounded, muted });
    this.state = { ...this.requireState(), volume: bounded, muted };
    this.publish();
    return this.requireState();
  }

  async selectAudioStream(sessionId: string, streamId: string): Promise<PlayerState> {
    const active = this.requireActive(sessionId);
    if (active.selection === null) throw new Error("Playback is starting");
    await active.selection.select("audio", streamId);
    this.assertActive(sessionId);
    return this.requireState();
  }

  async selectSubtitleStream(sessionId: string, streamId: string | null): Promise<PlayerState> {
    const active = this.requireActive(sessionId);
    if (active.selection === null) throw new Error("Playback is starting");
    await active.selection.select("subtitle", streamId);
    this.assertActive(sessionId);
    return this.requireState();
  }

  /** "auto", "original", or a rendition id. */
  async selectQuality(sessionId: string, choice: string): Promise<PlayerState> {
    const active = this.requireActive(sessionId);
    active.pendingMotion += 1;
    active.motionRevision += 1;
    try {
      await active.media.selectQuality(choice, this.requireState().positionSeconds);
      if (active.media.renditions.length > 0)
        void active.selection
          ?.rememberQuality(choice, active.media.renditions, active.media.originalUsable)
          .catch(() => undefined);
    } catch (cause) {
      if (!(cause instanceof MediaLoadCancelled)) {
        if (!active.media.ready) this.failActive(active, cause);
        throw cause;
      }
    } finally {
      active.pendingMotion -= 1;
      active.motionRevision += 1;
    }
    this.assertActive(sessionId);
    this.state = this.withQuality(this.requireState(), active);
    this.publish();
    return this.requireState();
  }

  private withQuality(state: PlayerState, active: ActiveSession): PlayerState {
    const { media } = active;
    state = {
      ...state,
      streams: media.streams,
      selectedAudioStreamId: media.audioId,
      selectedSubtitleStreamId: media.playsOriginal ? media.subtitleId : null,
      subtitlesUnavailable:
        !media.playsOriginal && active.session.streams.some((stream) => stream.kind === "subtitle"),
    };
    const quality = media.quality();
    if (quality !== undefined) return { ...state, quality };
    const { quality: _removed, ...rest } = state;
    return rest;
  }

  async resetTrack(sessionId: string, kind: TrackKind): Promise<PlayerState> {
    const active = this.requireActive(sessionId);
    if (active.selection === null) throw new Error("Playback is starting");
    await active.selection.reset(kind);
    this.assertActive(sessionId);
    return this.requireState();
  }

  async retryTrackMemory(sessionId: string): Promise<PlayerState> {
    const active = this.requireActive(sessionId);
    if (active.selection === null) throw new Error("Playback is starting");
    await active.selection.retry();
    this.assertActive(sessionId);
    return this.requireState();
  }

  async dismissTrackMemoryError(sessionId: string): Promise<PlayerState> {
    const active = this.requireActive(sessionId);
    if (active.selection === null) throw new Error("Playback is starting");
    await active.selection.dismissError();
    this.assertActive(sessionId);
    return this.requireState();
  }

  private async applyTrack(
    active: ActiveSession,
    kind: TrackKind,
    streamId: string | null,
  ): Promise<void> {
    const state = this.requireState();
    active.pendingMotion += 1;
    active.motionRevision += 1;
    try {
      if (kind === "subtitle" && streamId !== null && streamId !== state.selectedSubtitleStreamId) {
        this.state = { ...state, loadingSubtitleStreamId: streamId };
        this.publish();
      }
      if (
        kind === "audio" &&
        active.media.playsOriginal &&
        !active.media.paused &&
        streamId !== active.media.audioId
      ) {
        await this.samplePosition(active, state);
        this.assertActive(active.session.sessionId);
      }
      await active.media.select(kind, streamId, this.requireState().positionSeconds);
      this.assertActive(active.session.sessionId);
      this.state = this.withQuality(
        { ...this.requireState(), loadingSubtitleStreamId: null },
        active,
      );
      this.publish();
    } catch (cause) {
      if (!(cause instanceof MediaLoadCancelled) && !active.media.ready)
        this.failActive(active, cause);
      throw cause;
    } finally {
      active.pendingMotion -= 1;
      active.motionRevision += 1;
    }
  }

  private async recover(active: ActiveSession): Promise<void> {
    if (active.recovering) return;
    active.recovering = true;
    try {
      const state = this.requireState();
      await this.reloadMedia(active, state.positionSeconds, true);
    } finally {
      active.recovering = false;
    }
  }

  private async reloadMedia(
    active: ActiveSession,
    position: number,
    recover = false,
  ): Promise<void> {
    active.pendingMotion += 1;
    active.motionRevision += 1;
    try {
      this.state = { ...this.requireState(), bufferedRanges: [], buffering: !active.media.paused };
      this.publish();
      if (recover) await active.media.recover(position);
      else await active.media.reload(position);
      this.assertActive(active.session.sessionId);
      this.state = this.withQuality(
        { ...this.requireState(), positionSeconds: position, buffering: false },
        active,
      );
      this.publish();
    } catch (cause) {
      if (!(cause instanceof MediaLoadCancelled)) this.failActive(active, cause);
      throw cause;
    } finally {
      active.pendingMotion -= 1;
      active.motionRevision += 1;
    }
  }

  async setAudioOutput(sessionId: string, output: AudioOutput): Promise<PlayerState> {
    const active = this.requireActive(sessionId);
    active.media.audioOutput = output;
    await this.reloadMedia(active, this.requireState().positionSeconds);
    this.assertActive(sessionId);
    this.audioSettings.update({ audioOutput: output });
    this.state = { ...this.requireState(), audioOutput: output };
    this.publish();
    return this.requireState();
  }

  playbackTimeline() {
    return this.diagnostics.snapshot();
  }

  async info(sessionId: string): Promise<PlayerPlaybackInfo> {
    const active = this.requireActive(sessionId);
    const { media, session } = active;
    if (!media.ready) throw new PlaybackUnavailableError();
    const { sample, decoding } = await this.element.info();
    this.assertActive(sessionId);
    const source = media.info;
    return describePlayback(
      session,
      active.client.serverOrigin,
      { audio: media.audioId, subtitle: media.playsOriginal ? media.subtitleId : null },
      {
        player: "Lumen · FFmpeg",
        delivery: media.delivery,
        quality: media.quality() ?? null,
        playerSize: measuredSize(sample.playerWidth, sample.playerHeight),
        videoSize: measuredSize(sample.width, sample.height),
        droppedFrames: sample.dropped,
        corruptedFrames: sample.corrupted,
        decoding,
        processing: media.processing,
        inputVideo: media.inputVideo,
        localAcceleration: media.localAcceleration,
        superResolution: null,
        superResolutionTarget: sample.superResolutionTarget,
        pixelFormat: source?.outputVideo?.pixelFormat ?? null,
        colourPrimaries: source?.outputVideo?.colourPrimaries ?? null,
        colourTransfer: source?.outputVideo?.colourTransfer ?? null,
        frameRate: source?.frameRate ?? sample.frameRate ?? media.measuredFrameRate,
        frameRateEstimated: source?.frameRate == null,
        outputFrameRate: sample.outputFrameRate,
        displayRefreshRate: this.element.display.refreshRate,
        avSyncSeconds: null,
        estimatedAvSyncSeconds: sample.estimatedAvSyncSeconds ?? null,
        subtitlesUnavailable:
          !media.playsOriginal && session.streams.some((s) => s.kind === "subtitle"),
      },
    );
  }

  async sample(sessionId: string): Promise<WatchPlaybackSample | null> {
    const active = this.requireActive(sessionId);
    if (active.media.interrupted) throw new PlaybackUnavailableError();
    const revision = active.motionRevision;
    if (active.pendingMotion > 0 || !active.media.ready) return null;
    const before = performance.now();
    const sample = await this.watchSample(active);
    const after = performance.now();
    if (
      !sample ||
      after - before > 100 ||
      this.active !== active ||
      active.motionRevision !== revision ||
      !active.media.ready
    )
      return null;
    return {
      ...this.requireState(),
      positionSeconds: sample.position + active.media.offset,
      ended: sample.ended,
      speed: sample.speed,
      paused: sample.paused,
      advancing: !sample.paused && !sample.seeking && !sample.starved && !sample.ended,
      sampledAtMs: (before + after) / 2,
    };
  }

  recordSynchronization(fields: Parameters<PlaybackDiagnostics["record"]>[1]): void {
    this.diagnostics.record("watch_synchronization", fields);
  }

  private async motion(active: ActiveSession, command: MediaCommand): Promise<void> {
    active.motionRevision += 1;
    active.pendingMotion += 1;
    try {
      await this.element.request(command);
      this.assertActive(active.session.sessionId);
      if (command.kind === "seek")
        active.media.subtitles?.setPosition(this.requireState().positionSeconds);
    } finally {
      active.motionRevision += 1;
      active.pendingMotion -= 1;
    }
  }

  getState(): PlayerState | null {
    return this.state;
  }

  /** The account and item playing now. */
  nowPlaying(): { readonly connectionId: string; readonly itemId: string } | null {
    return this.active === null
      ? null
      : { connectionId: this.active.connectionId, itemId: this.active.session.itemId };
  }

  getActiveState(sessionId: string): PlayerState {
    this.assertActive(sessionId);
    return this.requireState();
  }

  private failActive(active: ActiveSession, cause: unknown): void {
    if (this.active !== active) return;
    this.diagnostics.record("playback_failure", {
      stage: this.state === null ? "startup" : "runtime",
      sessionId: active.session.sessionId,
    });
    this.startGeneration += 1;
    this.preload?.drop();
    void this.stopActive();
    this.onState(null);
    this.emitError(cause);
    this.emit("failure", cause instanceof Error ? cause.message : "Playback failed");
  }

  async stop(): Promise<void> {
    this.startGeneration += 1;
    this.preload?.drop();
    await this.stopActive();
  }

  /** Records where a session ended and closes it on the server. */
  private async finishSession(
    active: ActiveSession,
    savedState: PlayerState | null,
  ): Promise<void> {
    // Where playback ended counts too: watching to the end may stop before the next report.
    if (savedState !== null) {
      this.onProgress?.({ connectionId: active.connectionId, state: savedState });
      await active.reporter.saveProgress(savedState);
    }
    await active.reporter.end();
  }

  private stopActive(replacing = false): Promise<void> {
    if (this.stopping !== null) return this.stopping;
    const active = this.active;
    const state = this.state;
    this.active = null;
    this.state = null;
    this.syncDisplaySleepBlocker();
    this.starved = false;
    active?.reporter.retire();
    this.element.onFailure = null;
    const stopping = (async () => {
      if (!active) return;
      const saved = state === null ? null : await this.samplePosition(active, state);
      active.media.close();
      const finishing = this.finishSession(active, saved);
      if (replacing) void finishing.catch((cause) => this.emitError(cause));
      else await finishing;
    })();
    if (active !== null) active.stopping = stopping;
    this.stopping = stopping;
    const clearStopping = (): void => {
      if (this.stopping === stopping) this.stopping = null;
    };
    void stopping.then(clearStopping, clearStopping);
    return stopping;
  }

  async refreshState(): Promise<void> {
    const active = this.active;
    const state = this.state;
    if (
      active === null ||
      state === null ||
      this.refreshing === active ||
      !active.media.ready ||
      active.pendingMotion > 0
    )
      return;
    const revision = active.motionRevision;
    this.refreshing = active;
    try {
      const sample = await this.element.request({ kind: "sample" });
      const { position: value, duration, paused, ended, seeking, starved: pausedForCache } = sample;
      // A stop, replacement session, or user action makes this sample stale.
      if (
        this.active !== active ||
        this.state !== state ||
        !active.media.ready ||
        active.motionRevision !== revision
      )
        return;
      active.media.measuredFrameRate ??= sample.frameRate;
      if (ended) active.media.paused = true;
      let next: PlayerState = {
        ...state,
        positionSeconds:
          !seeking && value >= 0 ? value + active.media.offset : state.positionSeconds,
        durationSeconds: active.media.streaming
          ? active.session.durationSeconds
          : typeof duration === "number" && duration >= 0
            ? duration
            : state.durationSeconds,
        bufferedRanges: sample.ranges.map((range) => ({
          startSeconds: range.startSeconds + active.media.offset,
          endSeconds: range.endSeconds + active.media.offset,
        })),
        paused,
        ended,
        downloadedRanges: this.downloadedRanges(active, state.durationSeconds),
      };
      active.media.subtitles?.setPosition(next.positionSeconds);
      const adaptive = active.media.adaptive;
      if (adaptive !== null) {
        adaptive.setPosition(next.positionSeconds);
        // The element holds a few seconds; the bridge holds the rest of what is buffered.
        next = {
          ...next,
          bufferedRanges: [
            {
              startSeconds: next.positionSeconds,
              endSeconds: next.positionSeconds + adaptive.bufferAheadSeconds,
            },
          ],
        };
      }
      next = this.withQuality(next, active);

      // A seek waits on data just as a drained cache does, so the viewer sees both as buffering.
      next = {
        ...next,
        buffering:
          (pausedForCache === true || seeking === true) && ended !== true && !active.media.paused,
      };
      const starved =
        pausedForCache === true && seeking !== true && ended !== true && !active.media.paused;
      const now = Date.now();
      if (starved !== this.starved || now - this.lastBufferSampleMs >= 1000) {
        this.diagnostics.record(
          starved !== this.starved
            ? starved
              ? "buffer_starvation"
              : "buffer_recovery"
            : "buffer_sample",
          {
            sessionId: active.session.sessionId,
            aheadSeconds:
              (sample.ranges.find((r) => r.startSeconds <= value && r.endSeconds >= value)
                ?.endSeconds ?? value) - value,
            pausedForCache: pausedForCache === true,
            seeking: seeking === true,
            intentionalPause: active.media.paused,
            eof: ended === true,
            positionSeconds: next.positionSeconds,
          },
        );
        this.lastBufferSampleMs = now;
      }
      this.starved = starved;
      this.state = next;
      this.publish();
      this.preloadNext(active, next);
    } catch (cause) {
      if (this.active !== active || cause instanceof MediaLoadCancelled) return;
      this.emitError(cause);
    } finally {
      if (this.refreshing === active) this.refreshing = null;
    }
  }

  /** Reports the session to the server on the slower heartbeat / saved-progress cadence. */
  async tick(): Promise<void> {
    if (this.active === null || this.state === null) return;
    this.onProgress?.({ connectionId: this.active.connectionId, state: this.state });
    await this.active.reporter.tick(this.state);
  }

  /**
   * Once the viewer has watched most of an item, holds the start and end of the next one in
   * memory, so playing on reads them without waiting on the server.
   */
  private preloadNext(active: ActiveSession, state: PlayerState): void {
    const { preload, diagnostics } = this;
    const { client, session } = active;
    if (preload === null || active.preloadAsked || active.media.transcoded || client.offline)
      return;
    const durationMs = state.durationSeconds === null ? null : state.durationSeconds * 1000;
    if (!isWatchCompleted(state.positionSeconds * 1000, durationMs)) return;
    active.preloadAsked = true;
    void (async () => {
      const ticket =
        (await client.preloadNext?.(session.sessionId, session.itemId).catch(() => null)) ?? null;
      const spec =
        ticket === null ? null : mediaSpecOf(client.serverId, ticket.sourceId, ticket.media);
      if (ticket === null || spec === null || this.active !== active) return;
      const kept = this.store?.find(spec) ?? null;
      diagnostics.record("preload_started", { itemId: ticket.itemId });
      const outcome = await preload.start({
        spec,
        origin: client.serverOrigin,
        path: ticket.streamPath,
        token: session.grantToken,
        durationSeconds: ticket.durationSeconds,
        held: (chunk) => kept?.disk.has(chunk) === true,
      });
      diagnostics.record("preload_finished", {
        bytes: outcome.bytes,
        failed: outcome.failed,
      });
    })();
  }

  /** What of a downloaded file is on this device, as stretches of its timeline. */
  private downloadedRanges(
    active: ActiveSession,
    durationSeconds: number | null,
  ): PlayerState["downloadedRanges"] {
    const file = active.media.heldFile;
    if (file === null || file.pins === 0 || durationSeconds === null || durationSeconds <= 0)
      return [];
    // Bytes map to time only on average; it is close enough to show what is downloaded.
    const secondsPerByte = durationSeconds / file.spec.sizeBytes;
    return file.heldRanges().map(([start, end]) => ({
      startSeconds: start * secondsPerByte,
      endSeconds: end * secondsPerByte,
    }));
  }

  private async samplePosition(active: ActiveSession, state: PlayerState): Promise<PlayerState> {
    if (!active.media.ready) return state;
    let positionSeconds = state.positionSeconds;
    try {
      const { position } = await this.element.request({ kind: "sample" }, 150);
      if (Number.isFinite(position) && position >= 0)
        positionSeconds = position + active.media.offset;
    } catch {
      // The last sampled position is still useful if the window is already closing.
    }
    if (state.durationSeconds !== null)
      positionSeconds = Math.min(positionSeconds, state.durationSeconds);
    if (this.active === active && this.state === state) {
      this.state = { ...this.state, positionSeconds };
      this.publish();
    }
    return { ...state, positionSeconds };
  }

  private requireActive(sessionId: string): ActiveSession {
    if (this.active === null || this.active.session.sessionId !== sessionId)
      throw new Error("Playback session is not active");
    return this.active;
  }

  private assertActive(sessionId: string): void {
    this.requireActive(sessionId);
  }

  private requireState(): PlayerState {
    if (this.state === null) throw new Error("Playback state is unavailable");
    return this.state;
  }

  private syncDisplaySleepBlocker(): void {
    const playing = this.state !== null && !this.state.paused && !this.state.ended;
    if (playing && this.displaySleepBlocker === null) {
      this.displaySleepBlocker = powerSaveBlocker.start("prevent-display-sleep");
    } else if (!playing && this.displaySleepBlocker !== null) {
      powerSaveBlocker.stop(this.displaySleepBlocker);
      this.displaySleepBlocker = null;
    }
  }

  private publish(): void {
    this.syncDisplaySleepBlocker();
    if (this.state !== null) this.onState(this.state);
  }

  private emitError(cause: unknown): void {
    // Emitting "error" on an EventEmitter with no "error" listener throws,
    // which previously surfaced as UnhandledPromiseRejectionWarning from the
    // fire-and-forget tick()/pause()/seek()/volume() call sites.
    if (this.listenerCount("error") === 0) return;
    this.emit("error", cause instanceof Error ? cause : new Error(String(cause)));
  }

  private sanitized(session: PlayerSession): PlayerSession {
    const { grantToken: _grantToken, ...safe } = session;
    return safe as PlayerState & PlayerSession;
  }
}

/** The native player as watch groups drive it. */
export const watchPlayerFor = (controller: PlayerController): WatchPlayer<ServerClient> => ({
  start: ({ server, ...input }) => controller.start({ client: server, ...input }),
  stop: () => controller.stop(),
  getState: () => controller.getState(),
  sample: (sessionId) => controller.sample(sessionId),
  recordSynchronization: (fields) => controller.recordSynchronization(fields),
  seek: (sessionId, positionSeconds) => controller.seek(sessionId, positionSeconds),
  pause: (sessionId, paused) => controller.pause(sessionId, paused),
  speed: (sessionId, speed) => controller.speed(sessionId, speed),
  buffer: (sessionId) => controller.buffer(sessionId),
});

export const startNativePlayer = (controller: PlayerController): (() => void) => {
  // UI sampling is independent of the slower heartbeat / saved-progress cadence.
  const refreshTimer = setInterval(() => void controller.refreshState(), 250);
  const reportTimer = setInterval(() => void controller.tick(), 3_000);
  refreshTimer.unref();
  reportTimer.unref();
  return () => {
    clearInterval(refreshTimer);
    clearInterval(reportTimer);
  };
};
