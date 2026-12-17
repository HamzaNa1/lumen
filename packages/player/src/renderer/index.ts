import type { PlaybackRuntime, PlayerSurface } from "@lumen/client/runtime";
import type { PlayerBridge } from "../shared/bridge";
import { renderSubtitle } from "./subtitles";

const mountSurface = (player: PlayerBridge, element: HTMLElement): PlayerSurface => {
  element.dataset.lumenVideoSurface = "";
  void player.surface(true).catch(() => undefined);
  return {
    ready: Promise.resolve(),
    release: () => {
      delete element.dataset.lumenVideoSurface;
      void player.surface(false).catch(() => undefined);
    },
  };
};

export function createPlaybackRuntime(player: PlayerBridge): PlaybackRuntime {
  player.onSubtitle(renderSubtitle);
  return {
    start: async (itemId, startAtSeconds, title, replaces) => {
      await player.start(itemId, startAtSeconds, title, replaces);
    },
    pause: player.pause,
    seek: player.seek,
    frameStep: player.frameStep,
    volume: player.volume,
    selectAudio: player.selectAudio,
    selectQuality: player.selectQuality,
    resetTrack: player.resetTrack,
    retryTrackMemory: player.retryTrackMemory,
    dismissTrackMemoryError: player.dismissTrackMemoryError,
    selectSubtitle: player.selectSubtitle,
    info: player.info,
    allowPlayback: async () => undefined,
    stop: async () => {
      await player.stop();
    },
    state: player.state,
    onState: player.onState,
    onFailure: player.onFailure,
    mountSurface: (element) => mountSurface(player, element),
    fullscreen: player.fullscreen,
    fullscreenState: player.fullscreenState,
    onFullscreenChange: player.onFullscreenChange,
    nativeAudio: { output: player.audioOutput },
  };
}
