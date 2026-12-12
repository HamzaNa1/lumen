import type { LumenRuntime, PlayerSurface } from "@lumen/client/runtime";
import { artworkUrl } from "../shared/artworkUrl";
import type { DesktopBridge } from "../shared/bridge";

/**
 * Reports the surface in CSS pixels. The presentation backend owns native sizing
 * and drawing; the application only owns the element and its lifetime.
 */
const mountNativeSurface = (
  bridge: DesktopBridge,
  element: HTMLElement,
  onError: (cause: unknown) => void,
): PlayerSurface => {
  element.dataset.lumenVideoSurface = "";
  const syncSurface = async (): Promise<void> => {
    const bounds = element.getBoundingClientRect();
    if (bounds.width < 1 || bounds.height < 1) return;
    await bridge.player.surface({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    });
  };
  const ready = syncSurface();
  const observer = new ResizeObserver(() => void syncSurface().catch(onError));
  observer.observe(element);
  return {
    ready,
    release: () => {
      observer.disconnect();
      void bridge.player.surface(null).catch(() => undefined);
    },
  };
};

/** The shared application's platform on desktop: everything goes through the main process. */
export const createDesktopRuntime = (bridge: DesktopBridge): LumenRuntime => ({
  trackSettings: bridge.trackSettings,
  versions: bridge.versions,
  capabilities: {
    serverSwitching: true,
    nativeAudioOutput: true,
    trackSelection: true,
    fullscreen: true,
  },
  accounts: {
    ...bridge.accounts,
    fixedOrigin: null,
  },
  routes: bridge.routes,
  catalog: {
    home: bridge.library.home,
    libraries: bridge.library.list,
    music: bridge.library.music,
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
    startMusic: bridge.player.startMusic,
    stopMusic: bridge.player.stopMusic,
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
    // MPV starts playback without waiting for the viewer, so there is never anything to allow.
    allowPlayback: async () => undefined,
    stop: async () => {
      await bridge.player.stop();
    },
    state: bridge.player.state,
    onState: bridge.player.onState,
    onFailure: bridge.player.onFailure,
    mountSurface: (element, onError) => mountNativeSurface(bridge, element, onError),
    fullscreen: bridge.player.fullscreen,
    fullscreenState: bridge.player.fullscreenState,
    onFullscreenChange: bridge.player.onFullscreenChange,
    presentation: bridge.player.inline
      ? { kind: "inline" }
      : {
          kind: "external",
          display: bridge.player.display,
          onAction: bridge.player.onOverlayAction,
        },
    nativeAudio: { output: bridge.player.audioOutput },
  },
  watch: bridge.watch,
  downloads: bridge.downloads,
  appUpdates: bridge.updates,
  superResolution: bridge.superResolution,
});
