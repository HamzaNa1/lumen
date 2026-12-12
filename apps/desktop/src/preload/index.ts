import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "../shared/bridge";
import { composesVideo } from "../shared/videoCompositor";
import { prepareVideoSurface, releaseVideoSurface } from "./videoSurface";

// The main process validates every argument and shapes every result, so a channel's result is
// trusted to have the type the bridge declares for it.
const invoke = <T>(channel: string, ...args: ReadonlyArray<unknown>): Promise<T> =>
  ipcRenderer.invoke(channel, ...args) as Promise<T>;

const subscribe =
  <T>(channel: string) =>
  (callback: (value: T) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, value: T): void => callback(value);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };

const api: DesktopBridge = {
  versions: () => invoke("app:versions"),
  trackSettings: {
    read: () => invoke("track-settings:read"),
    update: (input) => invoke("track-settings:update", input),
  },
  watch: {
    retry: () => invoke("watch:retry"),
    state: () => invoke("watch:state"),
    action: (action) => invoke("watch:action", action),
    onState: subscribe("watch:state"),
  },
  accounts: {
    list: () => invoke("accounts:list"),
    discoverServer: (origin) => invoke("accounts:discover-server", origin),
    connect: (input) => invoke("accounts:connect", input),
    activate: (connectionId) => invoke("accounts:activate", connectionId),
    cancelActivate: () => invoke("accounts:cancel-activate"),
    remove: (connectionId) => invoke("accounts:remove", connectionId),
    onChange: subscribe("accounts:changed"),
  },
  routes: {
    add: (connectionId, origin) => invoke("routes:add", { connectionId, origin }),
    remove: (connectionId, origin) => invoke("routes:remove", { connectionId, origin }),
    discoverLan: () => invoke("routes:discover-lan"),
  },
  library: {
    home: () => invoke("library:home"),
    list: () => invoke("library:list"),
    music: (query) => invoke("library:music", query),
    items: (libraryId, cursor = null) => invoke("library:items", { libraryId, cursor }),
    itemDetails: (itemId) => invoke("library:item-details", itemId),
    episodeOrder: (itemId) => invoke("library:episode-order", itemId),
    setEpisodeOrder: (itemId, selection) =>
      invoke("library:set-episode-order", { itemId, selection }),
    matchOptions: (itemId, query) => invoke("library:match-options", { itemId, query }),
    setMatch: (itemId, selection) => invoke("library:set-match", { itemId, selection }),
    itemChildren: (itemId, cursor = null) => invoke("library:item-children", { itemId, cursor }),
    setWatched: (itemId, completed) => invoke("library:set-watched", { itemId, completed }),
    nextUp: (itemId) => invoke("library:next-up", itemId),
    adjacentEpisodes: (itemId) => invoke("library:adjacent-episodes", itemId),
    search: (query, libraryId = null, cursor = null) =>
      invoke("library:search", { query, libraryId, cursor }),
  },
  admin: {
    listUsers: () => invoke("admin:listUsers"),
    createUser: (input) => invoke("admin:createUser", input),
    updateUser: (input) => invoke("admin:updateUser", input),
    listLibraries: () => invoke("admin:listLibraries"),
    renameServer: (name) => invoke("admin:renameServer", name),
    metadataSettings: () => invoke("admin:metadataSettings"),
    transcodingSettings: () => invoke("admin:transcodingSettings"),
    updateTranscodingSettings: (settings) => invoke("admin:updateTranscodingSettings", settings),
    updateMetadataSettings: (input) => invoke("admin:updateMetadataSettings", input),
    createLibrary: (input) => invoke("admin:createLibrary", input),
    updateLibrary: (input) => invoke("admin:updateLibrary", input),
    deleteLibrary: (libraryId) => invoke("admin:deleteLibrary", libraryId),
    listRoots: (libraryId) => invoke("admin:listRoots", libraryId),
    addRoot: (input) => invoke("admin:addRoot", input),
    replaceRoot: (input) => invoke("admin:replaceRoot", input),
    deleteRoot: (rootId) => invoke("admin:deleteRoot", rootId),
    listDirectory: (path) => invoke("admin:listDirectory", path),
    startScan: (input) => invoke("admin:startScan", input),
    scanStatus: (runId) => invoke("admin:scanStatus", runId),
    jobLog: () => invoke("admin:jobLog"),
  },
  downloads: {
    state: () => invoke("downloads:state"),
    onChange: subscribe("downloads:changed"),
    add: (itemIds) => invoke("downloads:add", itemIds),
    remove: (id) => invoke("downloads:remove", id),
    pause: (id) => invoke("downloads:pause", id),
    resume: (id) => invoke("downloads:resume", id),
    keep: (id, keep) => invoke("downloads:keep", { id, keep }),
    removeAll: (watchedOnly) => invoke("downloads:remove-all", watchedOnly),
    clearCache: () => invoke("downloads:clear-cache"),
    updateSettings: (patch) => invoke("downloads:update-settings", patch),
    showRule: (show, episodes) =>
      invoke("downloads:show-rule", { showId: show.id, title: show.title, episodes }),
    artwork: (id) => invoke("downloads:artwork", id),
  },
  player: {
    startMusic: (input) => invoke("player:start-music", input),
    stopMusic: () => invoke("player:stop-music"),
    inline: composesVideo(process.platform),
    onFailure: subscribe("player:failure"),
    resetTrack: (sessionId, kind) => invoke("player:reset-track", { sessionId, kind }),
    retryTrackMemory: (sessionId) => invoke("player:retry-track-memory", sessionId),
    dismissTrackMemoryError: (sessionId) => invoke("player:dismiss-track-memory-error", sessionId),
    start: async (itemId, startAtSeconds, title, replaces) => {
      prepareVideoSurface();
      return invoke("player:start", { itemId, startAtSeconds, title, replaces });
    },
    pause: (sessionId, paused) => invoke("player:pause", { sessionId, paused }),
    seek: (sessionId, positionSeconds) => invoke("player:seek", { sessionId, positionSeconds }),
    frameStep: (sessionId, step) => invoke("player:frame-step", { sessionId, step }),
    volume: (sessionId, volume, muted) => invoke("player:volume", { sessionId, volume, muted }),
    surface: async (bounds) => {
      if (bounds !== null) prepareVideoSurface();
      else releaseVideoSurface();
      return invoke<{ ok: true }>("player:surface", bounds);
    },
    selectAudio: (sessionId, streamId) => invoke("player:select-audio", { sessionId, streamId }),
    selectQuality: (sessionId, choice) => invoke("player:select-quality", { sessionId, choice }),
    selectSubtitle: (sessionId, streamId) =>
      invoke("player:select-subtitle", { sessionId, streamId }),
    audioOutput: (sessionId, output) => invoke("player:audio-output", { sessionId, output }),
    info: (sessionId) => invoke("player:info", sessionId),
    state: () => invoke("player:state"),
    timeline: () => invoke("player:timeline"),
    display: (display) => invoke("player:display", display),
    displayState: () => invoke("player:display-state"),
    overlayAction: (action) => invoke("player:overlay-action", action),
    fullscreen: (enabled) => invoke("player:fullscreen", enabled),
    fullscreenState: () => invoke("player:fullscreen-state"),
    stop: () => invoke("player:stop"),
    onState: subscribe("player:state"),
    onDisplay: subscribe("player:display"),
    onOverlayAction: subscribe("player:overlay-action"),
    onFullscreenChange: subscribe("player:fullscreen-state"),
  },
  updates: {
    status: () => invoke("updates:status"),
    onChange: subscribe("updates:changed"),
    download: () => invoke("updates:download"),
    install: () => invoke("updates:install"),
    setAutomatic: (automatic) => invoke("updates:set-automatic", automatic),
  },
  superResolution: {
    enabled: () => invoke("player:super-resolution"),
    setEnabled: (enabled) => invoke("player:set-super-resolution", enabled),
  },
};

contextBridge.exposeInMainWorld("lumen", api);
