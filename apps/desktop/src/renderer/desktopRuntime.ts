import type { LumenRuntime } from "@lumen/client/runtime";
import { createPlaybackRuntime } from "@lumen/player/renderer";
import { artworkUrl } from "../shared/artworkUrl";
import type { DesktopBridge } from "../shared/bridge";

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
  playback: createPlaybackRuntime(bridge.player),
  watch: bridge.watch,
  downloads: bridge.downloads,
  appUpdates: bridge.updates,
});
