import { join } from "node:path";
import { type DesktopPlayer, openPlayer } from "@lumen/player/main";
import {
  app,
  type BrowserWindow,
  nativeTheme,
  powerSaveBlocker,
  protocol,
  type Session,
  screen,
  session,
  shell,
} from "electron";
import { ARTWORK_SCHEME } from "../shared/artworkUrl";
import { AccountRegistry } from "./accounts/AccountRegistry";
import { getOrCreateInstallationId } from "./accounts/InstallationId";
import { createTokenVault } from "./accounts/TokenVault";
import { PinnedCertificates } from "./api/PinnedCertificates";
import type { ServerClient } from "./api/ServerClient";
import { serverTransport } from "./api/serverTransport";
import { pinnedSocketOpener } from "./api/watchSocket";
import { ArtworkCache } from "./artwork/ArtworkCache";
import { DownloadManager } from "./downloads/DownloadManager";
import { registerIpcHandlers, unregisterIpcHandlers } from "./ipc/registerHandlers";
import { openMainWindowState, placeMainWindow, rememberMainWindowState } from "./MainWindowState";
import { openMediaStore } from "./media-store/openMediaStore";
import { JsonFileStore } from "./storage/JsonFileStore";
import {
  AppUpdates,
  githubReleasePage,
  openUpdateSettings,
  supportsAutoUpdates,
  type UpdateChannel,
} from "./updates/AppUpdates";
import { createMainWindow } from "./windows";

let mainWindow: BrowserWindow | null = null;
let player: DesktopPlayer | null = null;
let downloads: DownloadManager | null = null;
let quitting: "no" | "shuttingDown" | "ready" = "no";

const releasesUrl = "https://github.com/HamzaNa1/lumen/releases";

const updateChannel = async (): Promise<UpdateChannel | null> => {
  if (
    supportsAutoUpdates({
      platform: process.platform,
      isPackaged: app.isPackaged,
      portableExecutable: process.env.PORTABLE_EXECUTABLE_FILE,
    })
  ) {
    // Loaded only where it runs: reaching for the updater elsewhere sets up one that cannot work.
    const { autoUpdater } = await import("electron-updater");
    return { kind: "installer", source: autoUpdater };
  }
  const releases = process.env.LUMEN_E2E_RELEASES_URL ?? (app.isPackaged ? releasesUrl : null);
  return releases === null
    ? null
    : { kind: "page", page: githubReleasePage(releases, (url) => shell.openExternal(url)) };
};

const preloadPath = join(import.meta.dirname, "../preload/index.cjs");
const rendererPath = join(import.meta.dirname, "../renderer/index.html");

// A minute each way at 25 Mbps exceeds Chromium's default 150 MiB video quota.
app.commandLine.appendSwitch("mse-video-buffer-size-limit-mb", "384");
if (process.platform === "linux") app.commandLine.appendSwitch("ozone-platform", "x11");
protocol.registerSchemesAsPrivileged([
  { scheme: ARTWORK_SCHEME, privileges: { standard: true, secure: true } },
]);

const bootstrap = async (): Promise<void> => {
  await app.whenReady();
  // The interface is dark-only; keep native chrome (title bar, menus) consistent with it.
  nativeTheme.themeSource = "dark";
  const registry = await AccountRegistry.open();
  const installationId = await getOrCreateInstallationId(
    join(app.getPath("userData"), "installation.json"),
  );
  const windowState = await openMainWindowState(
    join(app.getPath("userData"), "main-window-state.json"),
  );
  const pins = new PinnedCertificates(() => registry.all());
  const pinnedSessions = new Set<Session>();
  // Anything Chromium already trusts still passes; a pinned certificate passes on its server's hosts.
  const installPins = (each: Session): void =>
    each.setCertificateVerifyProc((request, callback) =>
      callback(pins.trusts(request.hostname, request.certificate.data) ? 0 : -3),
    );
  const trustPinned = (each: Session): Session => {
    if (!pinnedSessions.has(each)) {
      pinnedSessions.add(each);
      installPins(each);
    }
    return each;
  };
  // Media has a connection pool of its own, so streaming bodies never hold a click in a queue.
  const [apiSession, mediaSession] = [
    trustPinned(session.fromPartition("lumen-api")),
    trustPinned(session.fromPartition("lumen-media")),
  ];
  // Servers are reached as Node's fetch reached them, without the system proxy.
  await Promise.all([apiSession, mediaSession].map((each) => each.setProxy({ mode: "direct" })));
  const mediaTransport = serverTransport(mediaSession);
  const store = await openMediaStore(join(app.getPath("userData"), "media"), mediaTransport);
  const clients = new Map<string, ServerClient>();
  const artwork = new ArtworkCache((partition) => trustPinned(session.fromPartition(partition)));
  protocol.handle(ARTWORK_SCHEME, (request) => {
    const connectionId = registry.active()?.connectionId;
    const client = connectionId === undefined ? undefined : clients.get(connectionId);
    return artwork.respond(
      request.url,
      connectionId === undefined || client === undefined ? null : { connectionId, client },
    );
  });
  mainWindow = createMainWindow({
    preloadPath,
    bounds: placeMainWindow(windowState.current, {
      primary: screen.getPrimaryDisplay().workArea,
      all: screen.getAllDisplays().map((display) => display.workArea),
    }),
    maximized: windowState.current.maximized,
  });
  rememberMainWindowState(mainWindow, windowState);
  downloads = await DownloadManager.open({
    directory: join(app.getPath("userData"), "downloads"),
    store,
    clientFor: (connectionId) => clients.get(connectionId) ?? null,
    artworkTransport: (connectionId) => artwork.transportFor(connectionId),
    nowPlaying: () => player?.nowPlaying() ?? null,
    vault: await createTokenVault("download-grants.bin"),
  });
  const manager = downloads;
  // A download in progress keeps the computer from sleeping, as playback does the display.
  let suspensionBlocker: number | null = null;
  manager.on("change", () => {
    const active = manager.isDownloading;
    if (active && suspensionBlocker === null)
      suspensionBlocker = powerSaveBlocker.start("prevent-app-suspension");
    else if (!active && suspensionBlocker !== null) {
      powerSaveBlocker.stop(suspensionBlocker);
      suspensionBlocker = null;
    }
  });
  player = await openPlayer({
    window: mainWindow,
    store,
    openSettings: JsonFileStore.open,
    onProgress: ({ connectionId, state }) => manager.observePlayback(connectionId, state),
  });
  const updates = new AppUpdates({
    channel: await updateChannel(),
    currentVersion: app.getVersion(),
    settings: await openUpdateSettings(join(app.getPath("userData"), "update-settings.json")),
    onChange: (status) => {
      if (mainWindow && !mainWindow.isDestroyed())
        mainWindow.webContents.send("updates:changed", status);
    },
  });
  registerIpcHandlers({
    registry,
    clients,
    artwork,
    serverTransport: serverTransport(apiSession),
    openWatchSocket: pinnedSocketOpener(pins),
    // Installing the procedure again drops what Chromium remembers of earlier verifications.
    onPinsChanged: () => {
      for (const each of pinnedSessions) installPins(each);
    },
    player,
    downloads,
    installationId,
    window: mainWindow,
    updates,
  });
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  try {
    if (rendererUrl !== undefined) await mainWindow.loadURL(rendererUrl);
    else await mainWindow.loadFile(rendererPath);
  } catch (cause) {
    // Quitting while the windows load cancels those loads, and nothing is left to start.
    if (quitting !== "no") return;
    throw cause;
  }
  mainWindow.once("closed", updates.start());
};

const shutDown = async (): Promise<void> => {
  await player?.stopBeforeClose();
  // Downloads record what they hold before the app goes, so nothing is fetched twice.
  await Promise.race([
    downloads?.close().catch((cause: unknown) => console.error("Failed to stop downloads", cause)),
    new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
  ]);
  downloads = null;
};

app.on("before-quit", (event) => {
  if (quitting !== "ready") {
    event.preventDefault();
    if (quitting === "no") {
      quitting = "shuttingDown";
      void shutDown().finally(() => {
        quitting = "ready";
        // macOS ignores a quit requested while it is still handling the ⌘Q that fired this event.
        setImmediate(() => app.quit());
      });
    }
    return;
  }
  unregisterIpcHandlers();
  player?.close();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (mainWindow === null) void bootstrap();
});

void bootstrap();
