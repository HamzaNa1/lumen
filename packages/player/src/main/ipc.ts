import { viewerPlayback, WatchPlaybackController } from "@lumen/client";
import { AudioOutput, FrameStep, type PlaybackInfo, TrackKind } from "@lumen/contracts";
import { Schema } from "effect";
import type { BrowserWindow } from "electron";
import type { PlaybackClient } from "./PlaybackClient";
import { type PlayerController, watchPlayerFor } from "./PlayerController";
import { broadcastPlayerFullscreen, playerFullscreen } from "./PlayerWindowState";
import type { OpenSettings } from "./Settings";
import { videoSettings } from "./VideoSettings";

export type HandlePlayerRequest = (
  name: string,
  action: (raw: unknown) => Promise<unknown>,
) => void;
export type ActivePlayback = () => { client: PlaybackClient; connectionId: string };

export function registerPlayerHandlers(
  window: BrowserWindow,
  player: PlayerController,
  openSettings: OpenSettings,
  handle: HandlePlayerRequest,
  activePlayback: ActivePlayback,
) {
  const fullscreen = playerFullscreen(window);
  broadcastPlayerFullscreen(window);
  const watch = new WatchPlaybackController(watchPlayerFor(player), (status) => {
    if (!window.isDestroyed()) window.webContents.send("watch:state", status);
  });
  const onPlayerFailure = (message: string) => watch.playerFailed(new Error(message));
  player.on("failure", onPlayerFailure);
  window.once("closed", () => {
    player.off("failure", onPlayerFailure);
    watch.close();
  });
  const commands = viewerPlayback(watch, {
    start: (itemId, startAtSeconds) =>
      player.start({
        ...activePlayback(),
        itemId,
        ...(startAtSeconds === undefined ? {} : { startAtSeconds }),
      }),
    pause: (sessionId, paused) => player.pause(sessionId, paused),
    seek: (sessionId, positionSeconds) => player.seek(sessionId, positionSeconds),
    frameStep: (sessionId, step) => player.frameStep(sessionId, step),
    getActiveState: (sessionId) => player.getActiveState(sessionId),
  });
  const video = videoSettings(window, openSettings);
  handle("player:super-resolution", video.enabled);
  handle("player:set-super-resolution", async (raw) =>
    video.setEnabled(Schema.decodeUnknownSync(Schema.Boolean)(raw)),
  );
  handle("player:reset-track", async (raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({ sessionId: Schema.String, kind: TrackKind }),
    )(raw);
    return player.resetTrack(input.sessionId, input.kind);
  });
  handle("player:retry-track-memory", async (raw) =>
    player.retryTrackMemory(Schema.decodeUnknownSync(Schema.String)(raw)),
  );
  handle("player:dismiss-track-memory-error", async (raw) =>
    player.dismissTrackMemoryError(Schema.decodeUnknownSync(Schema.String)(raw)),
  );
  handle("player:start", async (raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({
        itemId: Schema.String,
        startAtSeconds: Schema.optional(Schema.Number),
        title: Schema.optional(Schema.String),
        replaces: Schema.optional(Schema.String),
      }),
    )(raw);
    return commands.start(input.itemId, input.startAtSeconds, input.title, input.replaces);
  });
  handle("player:pause", async (raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({ sessionId: Schema.String, paused: Schema.Boolean }),
    )(raw);
    return commands.pause(input.sessionId, input.paused);
  });
  handle("player:seek", async (raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({ sessionId: Schema.String, positionSeconds: Schema.Number }),
    )(raw);
    return commands.seek(input.sessionId, input.positionSeconds);
  });
  handle("player:frame-step", async (raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({ sessionId: Schema.String, step: FrameStep }),
    )(raw);
    return commands.frameStep(input.sessionId, input.step);
  });
  handle("player:volume", async (raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({ sessionId: Schema.String, volume: Schema.Number, muted: Schema.Boolean }),
    )(raw);
    return player.volume(input.sessionId, input.volume, input.muted);
  });
  let surfaceRevision = 0;
  handle("player:surface", async (raw) => {
    const revision = ++surfaceRevision;
    const ready = Schema.decodeUnknownSync(Schema.Boolean)(raw);
    if (!ready) await player.stop();
    if (revision === surfaceRevision) watch.setSurfaceReady(ready);
    return { ok: true };
  });
  handle("player:select-audio", async (raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({ sessionId: Schema.String, streamId: Schema.String }),
    )(raw);
    return player.selectAudioStream(input.sessionId, input.streamId);
  });
  handle("player:select-quality", async (raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({
        sessionId: Schema.String,
        choice: Schema.String.check(Schema.isMinLength(1)),
      }),
    )(raw);
    return player.selectQuality(input.sessionId, input.choice);
  });
  handle("player:select-subtitle", async (raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({ sessionId: Schema.String, streamId: Schema.NullOr(Schema.String) }),
    )(raw);
    return player.selectSubtitleStream(input.sessionId, input.streamId);
  });
  handle("player:audio-output", async (raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({ sessionId: Schema.String, output: AudioOutput }),
    )(raw);
    return player.setAudioOutput(input.sessionId, input.output);
  });
  handle(
    "player:info",
    async (raw): Promise<PlaybackInfo> => ({
      ...(await player.info(Schema.decodeUnknownSync(Schema.String)(raw))),
      sync: watch.syncInfo(),
    }),
  );
  handle("player:state", async () => player.getState());
  handle("player:timeline", async () => player.playbackTimeline());
  handle("player:fullscreen", async (raw) =>
    fullscreen(Schema.decodeUnknownSync(Schema.Boolean)(raw)),
  );
  handle("player:fullscreen-state", async () => window.isFullScreen());
  handle("player:stop", async () => {
    await watch.stop();
    return { ok: true };
  });
  return watch;
}
