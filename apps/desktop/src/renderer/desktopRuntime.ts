import type { LumenRuntime, PlayerSurface } from "@lumen/client/runtime";
import { artworkUrl } from "../shared/artworkUrl";
import type { DesktopBridge } from "../shared/bridge";

const mountSurface = (bridge: DesktopBridge, element: HTMLElement): PlayerSurface => {
  element.dataset.lumenVideoSurface = "";
  void bridge.player.surface(true).catch(() => undefined);
  return {
    ready: Promise.resolve(),
    release: () => {
      delete element.dataset.lumenVideoSurface;
      void bridge.player.surface(false).catch(() => undefined);
    },
  };
};

/** The shared application's platform on desktop: everything goes through the main process. */
export const createDesktopRuntime = (bridge: DesktopBridge): LumenRuntime => ({
  trackSettings: bridge.trackSettings,
  superResolution: bridge.superResolution,
  versions: bridge.versions,
  capabilities: {
    serverSwitching: true,
    nativeAudioOutput: true,
    fullscreen: true,
  },
  accounts: {
    ...bridge.accounts,
    fixedOrigin: null,
  },
  routes: bridge.routes,
  catalog: {
    home: bridge.library.home,
    setContinueWatchingVisibility: bridge.library.setContinueWatchingVisibility,
    libraries: bridge.library.list,
    items: bridge.library.items,
    itemDetails: bridge.library.itemDetails,
    itemChildren: bridge.library.itemChildren,
    nextUp: bridge.library.nextUp,
    adjacentEpisodes: bridge.library.adjacentEpisodes,
    setWatched: bridge.library.setWatched,
    search: bridge.library.search,
    episodeOrder: bridge.library.episodeOrder,
    setEpisodeOrder: bridge.library.setEpisodeOrder,
    matchOptions: bridge.library.matchOptions,
    setMatch: bridge.library.setMatch,
  },
  admin: bridge.admin,
  artwork: { url: artworkUrl },
  playback: {
    start: async (itemId, startAtSeconds, title, replaces) => {
      await bridge.player.start(itemId, startAtSeconds, title, replaces);
    },
    pause: bridge.player.pause,
    seek: bridge.player.seek,
    frameStep: bridge.player.frameStep,
    volume: bridge.player.volume,
    selectAudio: bridge.player.selectAudio,
    selectQuality: bridge.player.selectQuality,
    resetTrack: bridge.player.resetTrack,
    retryTrackMemory: bridge.player.retryTrackMemory,
    dismissTrackMemoryError: bridge.player.dismissTrackMemoryError,
    selectSubtitle: bridge.player.selectSubtitle,
    info: bridge.player.info,
    allowPlayback: async () => undefined,
    stop: async () => {
      await bridge.player.stop();
    },
    state: bridge.player.state,
    onState: bridge.player.onState,
    onFailure: bridge.player.onFailure,
    mountSurface: (element) => mountSurface(bridge, element),
    fullscreen: bridge.player.fullscreen,
    fullscreenState: bridge.player.fullscreenState,
    onFullscreenChange: bridge.player.onFullscreenChange,
    nativeAudio: { output: bridge.player.audioOutput },
  },
  watch: bridge.watch,
  downloads: bridge.downloads,
  appUpdates: bridge.updates,
});
