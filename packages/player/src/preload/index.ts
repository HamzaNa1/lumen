import type { PlayerApi } from "../shared/bridge";
import { onSubtitle, releaseVideoSurface } from "./videoSurface";

export const createPlayerApi = (
  invoke: <T>(channel: string, ...args: ReadonlyArray<unknown>) => Promise<T>,
  subscribe: <T>(channel: string) => (callback: (value: T) => void) => () => void,
): PlayerApi => ({
  superResolution: {
    enabled: () => invoke("player:super-resolution"),
    setEnabled: (enabled) => invoke("player:set-super-resolution", enabled),
  },
  player: {
    onSubtitle,
    onFailure: subscribe("player:failure"),
    resetTrack: (sessionId, kind) => invoke("player:reset-track", { sessionId, kind }),
    retryTrackMemory: (sessionId) => invoke("player:retry-track-memory", sessionId),
    dismissTrackMemoryError: (sessionId) => invoke("player:dismiss-track-memory-error", sessionId),
    start: async (itemId, startAtSeconds, title, replaces) => {
      return invoke("player:start", { itemId, startAtSeconds, title, replaces });
    },
    pause: (sessionId, paused) => invoke("player:pause", { sessionId, paused }),
    seek: (sessionId, positionSeconds) => invoke("player:seek", { sessionId, positionSeconds }),
    frameStep: (sessionId, step) => invoke("player:frame-step", { sessionId, step }),
    volume: (sessionId, volume, muted) => invoke("player:volume", { sessionId, volume, muted }),
    surface: async (ready) => {
      if (!ready) releaseVideoSurface();
      return invoke<{ ok: true }>("player:surface", ready);
    },
    selectAudio: (sessionId, streamId) => invoke("player:select-audio", { sessionId, streamId }),
    selectQuality: (sessionId, choice) => invoke("player:select-quality", { sessionId, choice }),
    selectSubtitle: (sessionId, streamId) =>
      invoke("player:select-subtitle", { sessionId, streamId }),
    audioOutput: (sessionId, output) => invoke("player:audio-output", { sessionId, output }),
    info: (sessionId) => invoke("player:info", sessionId),
    state: () => invoke("player:state"),
    timeline: () => invoke("player:timeline"),
    fullscreen: (enabled) => invoke("player:fullscreen", enabled),
    fullscreenState: () => invoke("player:fullscreen-state"),
    stop: () => invoke("player:stop"),
    onState: subscribe("player:state"),
    onFullscreenChange: subscribe("player:fullscreen-state"),
  },
});
