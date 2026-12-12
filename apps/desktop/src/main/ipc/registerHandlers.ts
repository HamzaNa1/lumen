import {
  type FetchLike,
  RequestCancelledError,
  ServerUnreachableError,
  viewerPlayback,
  WatchPlaybackController,
} from "@lumen/client";
import {
  AudioOutput,
  ConnectionInput,
  DownloadSettingsPatch,
  EpisodeOrderSelection,
  FrameStep,
  IpcLibrarySearch,
  IpcPlayerSurfaceBounds,
  LibraryAccess,
  MetadataMatchSelection,
  MusicQuery,
  MusicStart,
  normalizeOrigin,
  type PlaybackInfo,
  PlayerAction,
  PlayerDisplay,
  type ServerDiscovery,
  sendsTokenInClear,
  sortServerRoutes,
  TrackKind,
  TrackPreferencesPatch,
  TranscodingSettings,
  UserRole,
  usableServerRoutes,
  WatchAction,
} from "@lumen/contracts";
import { Schema } from "effect";
import { app, type BrowserWindow, type IpcMainInvokeEvent, ipcMain, powerMonitor } from "electron";
import type { AccountRegistry, StoredAccount } from "../accounts/AccountRegistry";
import { deviceIdForAccount } from "../accounts/InstallationId";
import { hasSessionToken, RouteManager } from "../api/RouteManager";
import { ServerClient, ServerHttpError } from "../api/ServerClient";
import type { ArtworkCache } from "../artwork/ArtworkCache";
import type { Account, DownloadManager } from "../downloads/DownloadManager";
import { bundledMpvVersion } from "../player/MpvProcess";
import type { PlaybackBridge } from "../player/PlaybackBridge";
import { type PlaybackClient, withOfflineFallback } from "../player/PlaybackClient";
import { type PlayerController, watchPlayerFor } from "../player/PlayerController";
import type { PlayerOverlayWindow } from "../player/PlayerOverlayWindow";
import { playerFullscreen } from "../player/PlayerWindowState";
import type { VideoSettingsStore } from "../player/VideoSettingsStore";
import type { AppUpdates } from "../updates/AppUpdates";

const decode = <S extends Schema.Decoder<unknown, never>>(schema: S, value: unknown): S["Type"] =>
  Schema.decodeUnknownSync(schema)(value);
const requestId = (): string => crypto.randomUUID();

const validateClient = async (client: ServerClient, signal?: AbortSignal) => {
  try {
    return await client.me(signal);
  } catch (cause) {
    if (cause instanceof ServerHttpError && cause.status === 401)
      throw new Error("Sign-in required");
    throw cause;
  }
};

const trustedSender = (event: IpcMainInvokeEvent): boolean => {
  const url = event.senderFrame?.url ?? event.sender.getURL();
  return (
    url.startsWith("file://") ||
    url.startsWith("lumen://") ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//u.test(url)
  );
};

const registeredHandlers: string[] = [];

export interface IpcDependencies {
  readonly registry: AccountRegistry;
  readonly clients: Map<string, ServerClient>;
  readonly artwork: ArtworkCache;
  readonly serverTransport: FetchLike;
  readonly openWatchSocket: (url: URL) => WebSocket;
  readonly onPinsChanged: () => void;
  readonly player: PlayerController;
  readonly downloads: DownloadManager;
  readonly bridge: PlaybackBridge;
  readonly installationId: string;
  readonly window: BrowserWindow;
  readonly overlay: PlayerOverlayWindow | undefined;
  readonly updates: AppUpdates;
  readonly videoSettings: VideoSettingsStore;
}

const activeClient = (dependencies: IpcDependencies): ServerClient => {
  const account = dependencies.registry.active();
  if (account === null) throw new Error("No active connection");
  const client = dependencies.clients.get(account.connectionId);
  if (client === undefined) throw new Error("Active connection is unavailable");
  return client;
};

const activeAccount = (dependencies: IpcDependencies): Account => {
  const account = dependencies.registry.active();
  if (account === null) throw new Error("No active connection");
  return { connectionId: account.connectionId, serverId: account.serverId, origin: account.origin };
};

/**
 * Plays from the server while it can be reached, and from this device's downloads when it
 * cannot, including when the app started without reaching it.
 */
const playbackClient = (dependencies: IpcDependencies): PlaybackClient => {
  const account = activeAccount(dependencies);
  const offline = dependencies.downloads.offlineClient(account);
  const online = dependencies.clients.get(account.connectionId);
  return online === undefined
    ? offline
    : withOfflineFallback(online, offline, (itemId) =>
        dependencies.downloads.downloadForPlayback(account.connectionId, itemId),
      );
};

const activeConnectionId = (dependencies: IpcDependencies): string => {
  const account = dependencies.registry.active();
  if (account === null) throw new Error("No active connection");
  return account.connectionId;
};

export const registerIpcHandlers = (dependencies: IpcDependencies): void => {
  const fullscreen = playerFullscreen(dependencies.window);
  const watch = new WatchPlaybackController(watchPlayerFor(dependencies.player), (status) => {
    for (const window of [dependencies.window, dependencies.overlay?.window]) {
      if (window && !window.isDestroyed()) window.webContents.send("watch:state", status);
    }
  });
  const onPlayerFailure = (message: string) => watch.playerFailed(new Error(message));
  const onDownloadsChange = () => {
    if (!dependencies.window.isDestroyed())
      dependencies.window.webContents.send("downloads:changed");
  };
  const notifyAccountsChanged = (): void => {
    if (!dependencies.window.isDestroyed())
      dependencies.window.webContents.send("accounts:changed");
  };
  const routeManager = new RouteManager({
    registry: dependencies.registry,
    clients: dependencies.clients,
    serverTransport: dependencies.serverTransport,
    onPinsChanged: dependencies.onPinsChanged,
    onRouteChanged: (connectionId) => {
      if (dependencies.registry.active()?.connectionId === connectionId) watch.reconnect();
      notifyAccountsChanged();
    },
    onRouteListChanged: notifyAccountsChanged,
  });
  const onResume = (): void => {
    const active = dependencies.registry.active();
    if (active !== null)
      void routeManager.recheckActiveRoute(active.connectionId, { checkCurrent: true });
  };
  const onFocus = (): void => {
    const active = dependencies.registry.active();
    if (active !== null) routeManager.onWindowFocus(active.connectionId);
  };
  const stopRouteMonitoring = routeManager.startMonitoring(
    () => dependencies.registry.active()?.connectionId ?? null,
  );
  powerMonitor.on("resume", onResume);
  dependencies.window.on("focus", onFocus);
  dependencies.downloads.on("change", onDownloadsChange);
  dependencies.player.on("failure", onPlayerFailure);
  dependencies.window.once("closed", () => {
    cancelActivation();
    stopRouteMonitoring();
    powerMonitor.off("resume", onResume);
    dependencies.window.off("focus", onFocus);
    dependencies.player.off("failure", onPlayerFailure);
    dependencies.downloads.off("change", onDownloadsChange);
    watch.close();
  });
  const commands = viewerPlayback(watch, {
    start: (itemId, startAtSeconds) =>
      dependencies.player.start({
        client: playbackClient(dependencies),
        connectionId: activeConnectionId(dependencies),
        itemId,
        ...(startAtSeconds === undefined ? {} : { startAtSeconds }),
      }),
    pause: (sessionId, paused) => dependencies.player.pause(sessionId, paused),
    seek: (sessionId, positionSeconds) => dependencies.player.seek(sessionId, positionSeconds),
    frameStep: (sessionId, step) => dependencies.player.frameStep(sessionId, step),
    getActiveState: (sessionId) => dependencies.player.getActiveState(sessionId),
  });
  const discoveredServers = new Map<string, ServerDiscovery>();
  let activeActivation: {
    readonly connectionId: string;
    readonly cancel: () => void;
  } | null = null;
  const cancelActivation = (connectionId?: string): void => {
    if (activeActivation === null) return;
    if (connectionId !== undefined && activeActivation.connectionId !== connectionId) return;
    const current = activeActivation;
    activeActivation = null;
    current.cancel();
  };
  let playerDisplay: PlayerDisplay | null = null;
  const endAccountActivity = async (
    ...connectionIds: ReadonlyArray<string | undefined>
  ): Promise<void> => {
    watch.disconnect();
    for (const connectionId of new Set(connectionIds)) {
      if (connectionId !== undefined) dependencies.clients.get(connectionId)?.cancelPending();
    }
    await dependencies.player.stop();
  };
  const restoreClient = async (
    account: StoredAccount,
    signal: AbortSignal,
    onClient: (client: ServerClient) => void,
  ): Promise<ServerClient> => {
    const cached = dependencies.clients.get(account.connectionId);
    if (cached !== undefined) {
      const attemptedOrigin = cached.serverOrigin;
      try {
        await validateClient(cached, signal);
      } catch (cause) {
        if (signal.aborted) throw new RequestCancelledError();
        // Only an unreachable route fails over on its own. Anything else that answered there (an
        // error, a proxy's login page or 401) may not be this server, so try another route.
        if (cause instanceof ServerUnreachableError) throw cause;
        if ((await routeManager.failover(account.connectionId, cached, attemptedOrigin)) === null)
          throw cause;
        await validateClient(cached, signal);
      }
      if (signal.aborted) throw new RequestCancelledError();
      return cached;
    }
    const session = await dependencies.registry.session(account.connectionId);
    if (signal.aborted) throw new RequestCancelledError();
    if (session === null || (!hasSessionToken(session) && typeof session.refreshToken !== "string"))
      throw new Error("Sign-in required");
    let resolved: Awaited<ReturnType<RouteManager["resolveAccountRoute"]>>;
    try {
      resolved = await routeManager.resolveAccountRoute(account, session, { signal });
    } catch (cause) {
      if (signal.aborted) throw new RequestCancelledError();
      if (cause instanceof ServerHttpError && cause.status === 401)
        throw new Error("Sign-in required");
      throw cause;
    }
    if (signal.aborted) throw new RequestCancelledError();
    const client = new ServerClient({
      origin: resolved.origin,
      fetchImpl: dependencies.serverTransport,
      openSocket: dependencies.openWatchSocket,
      onUnreachable: (failedOrigin) =>
        routeManager.failover(account.connectionId, client, failedOrigin),
    });
    onClient(client);
    const identity = await client.identity(signal);
    if (signal.aborted) throw new RequestCancelledError();
    if (identity.serverId !== account.serverId)
      throw new Error("Server identity changed; remove this connection and enroll it again");
    await dependencies.registry.updateServerName(identity.serverId, identity.displayName);
    if (signal.aborted) throw new RequestCancelledError();
    if (hasSessionToken(session)) client.setSession(session);
    else if (typeof session.refreshToken === "string") {
      if (resolved.route.source !== "manual")
        throw new Error("Cannot migrate a legacy session over an auto-detected route");
      const migrated = await client
        .migrateLegacySession(session.refreshToken, signal)
        .catch((cause) => {
          if (cause instanceof ServerHttpError && cause.status === 401)
            throw new Error("Sign-in required");
          throw cause;
        });
      if (signal.aborted) throw new RequestCancelledError();
      await dependencies.registry.updateSession(account.connectionId, migrated);
    } else throw new Error("Sign-in required");
    const user = await validateClient(client, signal);
    if (signal.aborted) throw new RequestCancelledError();
    if (user.role !== account.role) {
      await dependencies.registry.updateRole(account.connectionId, user.role);
      const current = client.currentSession;
      if (current !== null) client.setSession({ ...current, role: user.role });
    }
    if (signal.aborted) throw new RequestCancelledError();
    await dependencies.registry.updateOrigin(account.connectionId, client.serverOrigin);
    if (signal.aborted) throw new RequestCancelledError();
    return client;
  };
  const handle = <A>(
    name: string,
    action: (event: IpcMainInvokeEvent, ...args: ReadonlyArray<unknown>) => Promise<A>,
  ): void => {
    registeredHandlers.push(name);
    ipcMain.handle(name, async (event, ...args) => {
      if (!trustedSender(event)) throw new Error("IPC sender is not trusted");
      return action(event, ...args);
    });
  };

  handle("track-settings:read", async () => activeClient(dependencies).trackPreferences());
  handle("track-settings:update", async (_event, raw) =>
    activeClient(dependencies).updateTrackPreferences(decode(TrackPreferencesPatch, raw)),
  );
  handle("player:reset-track", async (_event, raw) => {
    const input = decode(Schema.Struct({ sessionId: Schema.String, kind: TrackKind }), raw);
    return dependencies.player.resetTrack(input.sessionId, input.kind);
  });
  handle("player:retry-track-memory", async (_event, raw) =>
    dependencies.player.retryTrackMemory(decode(Schema.String, raw)),
  );
  handle("player:dismiss-track-memory-error", async (_event, raw) =>
    dependencies.player.dismissTrackMemoryError(decode(Schema.String, raw)),
  );
  handle("accounts:list", async () => dependencies.registry.list());
  handle("accounts:discover-server", async (_event, raw) => {
    const input = decode(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)), raw);
    const discovery = await new ServerClient({
      origin: input,
      fetchImpl: dependencies.serverTransport,
    }).discover();
    discoveredServers.set(discovery.origin, discovery);
    return discovery;
  });
  handle("accounts:connect", async (_event, raw) => {
    const input = decode(ConnectionInput, raw);
    let connectionId = requestId();
    let boundConnectionId: string | null = null;
    const client = new ServerClient({
      origin: input.origin,
      fetchImpl: dependencies.serverTransport,
      openSocket: dependencies.openWatchSocket,
      onUnreachable: (failedOrigin) =>
        boundConnectionId === null
          ? Promise.resolve(null)
          : routeManager.failover(boundConnectionId, client, failedOrigin),
    });
    const discovery = discoveredServers.get(client.serverOrigin);
    if (discovery === undefined) throw new Error("Connect to the server first");
    const identity = await client.identity();
    if (identity.serverId !== discovery.identity.serverId)
      throw new Error("Server identity changed; connect to the server again");
    const deviceId = deviceIdForAccount(
      dependencies.installationId,
      identity.serverId,
      input.username,
    );
    const setupRequired = await client.setupRequired(discovery.setupRequired);
    const session = await (setupRequired
      ? client.register(input, deviceId)
      : client.login(input, deviceId));
    const user = await client.me();
    const current = client.currentSession ?? session;
    connectionId =
      (await dependencies.registry.list()).accounts.find(
        (account) => account.serverId === identity.serverId && account.userId === session.userId,
      )?.connectionId ?? connectionId;
    cancelActivation();
    await endAccountActivity(dependencies.registry.active()?.connectionId, connectionId);
    try {
      await dependencies.registry.save({
        connectionId,
        serverId: identity.serverId,
        serverName: identity.displayName,
        origin: client.serverOrigin,
        username: input.username,
        userId: session.userId,
        role: user.role,
        sessionId: current.sessionId,
        accessToken: current.accessToken,
        accessExpiresAtMs: current.accessExpiresAtMs,
      });
    } catch (cause) {
      throw new Error(
        `${setupRequired ? "Account created" : "Sign-in succeeded"}, but this device could not save the connection. Sign in with the same credentials to retry.`,
        { cause },
      );
    }
    boundConnectionId = connectionId;
    dependencies.clients.set(connectionId, client);
    void routeManager.syncServerRoutes(connectionId, client, current).catch(() => false);
    watch.connect(client, connectionId);
    discoveredServers.delete(normalizeOrigin(input.origin));
    void dependencies.downloads.connectionReady(connectionId);
    return dependencies.registry.list();
  });
  handle("accounts:activate", async (_event, raw) => {
    const connectionId = decode(Schema.String, raw);
    const account = dependencies.registry.find(connectionId);
    if (account === null) throw new Error("Connection not found");
    cancelActivation();
    const controller = new AbortController();
    let restoringClient: ServerClient | null = null;
    const attempt = {
      connectionId,
      cancel: () => {
        controller.abort(new RequestCancelledError());
        restoringClient?.cancelPending();
      },
    };
    activeActivation = attempt;
    try {
      const client = await restoreClient(account, controller.signal, (created) => {
        restoringClient = created;
      });
      if (controller.signal.aborted || activeActivation !== attempt)
        throw new RequestCancelledError();
      if (dependencies.registry.active()?.connectionId !== connectionId) {
        await endAccountActivity(dependencies.registry.active()?.connectionId);
      }
      if (
        controller.signal.aborted ||
        activeActivation !== attempt ||
        dependencies.registry.find(connectionId) === null
      )
        throw new RequestCancelledError();
      dependencies.clients.set(connectionId, client);
      void routeManager
        .syncServerRoutes(connectionId, client, client.currentSession)
        .catch(() => false);
      if (controller.signal.aborted || activeActivation !== attempt)
        throw new RequestCancelledError();
      await dependencies.registry.activate(connectionId);
      watch.connect(client, connectionId);
      void dependencies.downloads.connectionReady(connectionId);
      return dependencies.registry.list();
    } finally {
      if (activeActivation === attempt) activeActivation = null;
    }
  });
  handle("accounts:cancel-activate", async () => {
    cancelActivation();
  });
  handle("accounts:remove", async (_event, raw) => {
    const connectionId = decode(Schema.String, raw);
    cancelActivation(connectionId);
    if (dependencies.registry.active()?.connectionId === connectionId)
      await endAccountActivity(connectionId);
    else dependencies.clients.get(connectionId)?.cancelPending();
    dependencies.clients.delete(connectionId);
    await dependencies.registry.remove(connectionId);
    // Media kept for an account goes with it; nothing of it should outlive the sign-out.
    await dependencies.downloads.removeConnection(connectionId).catch((cause: unknown) => {
      console.error("Failed to remove a removed connection's downloads", cause);
    });
    // The connection is already gone; images left behind cost disk space, not correctness.
    await dependencies.artwork.forget(connectionId).catch((cause: unknown) => {
      console.error("Failed to clear a removed connection's artwork", cause);
    });
    return dependencies.registry.list();
  });
  handle("routes:add", async (_event, raw) => {
    const input = decode(
      Schema.Struct({
        connectionId: Schema.String.check(Schema.isMinLength(1)),
        origin: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
      }),
      raw,
    );
    const account = dependencies.registry.find(input.connectionId);
    if (account === null) throw new Error("Connection not found");
    const normalized = normalizeOrigin(input.origin);
    const session =
      dependencies.clients.get(input.connectionId)?.currentSession ??
      (await dependencies.registry.session(input.connectionId));
    // A route this token was not issued for is saved, but nothing of the session goes to it.
    const needsSignIn = sendsTokenInClear({ origin: normalized }, account.credentialOrigin);
    const probe = await routeManager.probeManualRoute(
      normalized,
      account.serverId,
      needsSignIn ? null : session,
    );
    await dependencies.registry.addRoute(input.connectionId, normalized);
    const client = dependencies.clients.get(input.connectionId);
    const updated = dependencies.registry.find(input.connectionId);
    if (probe.reachable && updated !== null) {
      const ordered = sortServerRoutes(
        usableServerRoutes(updated.routes, updated.credentialOrigin),
        updated.origin,
      );
      const preferred = ordered[0]?.origin;
      if (client !== undefined && preferred === normalized && client.serverOrigin !== normalized) {
        await routeManager.switchClientOrigin(input.connectionId, client, normalized);
      } else if (client === undefined && preferred === normalized) {
        await dependencies.registry.updateOrigin(input.connectionId, normalized);
        notifyAccountsChanged();
      } else {
        notifyAccountsChanged();
      }
    } else {
      notifyAccountsChanged();
    }
    return dependencies.registry.list();
  });
  handle("routes:remove", async (_event, raw) => {
    const input = decode(
      Schema.Struct({
        connectionId: Schema.String.check(Schema.isMinLength(1)),
        origin: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
      }),
      raw,
    );
    const switched = await routeManager.removeRoute(input.connectionId, input.origin);
    if (!switched) notifyAccountsChanged();
    return dependencies.registry.list();
  });
  handle("routes:discover-lan", async () => routeManager.discoverLanCandidates());
  handle("library:list", async () => activeClient(dependencies).libraries());
  handle("library:home", async () => activeClient(dependencies).home());
  handle("library:items", async (_event, raw) => {
    const input = decode(
      Schema.Struct({ libraryId: Schema.String, cursor: Schema.NullOr(Schema.String) }),
      raw,
    );
    return activeClient(dependencies).items(input.libraryId, input.cursor);
  });
  handle("library:item-details", async (_event, raw) =>
    activeClient(dependencies).itemDetails(decode(Schema.String, raw)),
  );
  handle("library:episode-order", async (_event, raw) =>
    activeClient(dependencies).episodeOrder(decode(Schema.String, raw)),
  );
  handle("library:set-episode-order", async (_event, raw) => {
    const input = decode(
      Schema.Struct({ itemId: Schema.String, selection: EpisodeOrderSelection }),
      raw,
    );
    return activeClient(dependencies).setEpisodeOrder(input.itemId, input.selection);
  });
  handle("library:match-options", async (_event, raw) => {
    const input = decode(
      Schema.Struct({ itemId: Schema.String, query: Schema.NullOr(Schema.String) }),
      raw,
    );
    return activeClient(dependencies).matchOptions(input.itemId, input.query);
  });
  handle("library:set-match", async (_event, raw) => {
    const input = decode(
      Schema.Struct({ itemId: Schema.String, selection: MetadataMatchSelection }),
      raw,
    );
    return activeClient(dependencies).setMatch(input.itemId, input.selection);
  });
  handle("library:item-children", async (_event, raw) => {
    const input = decode(
      Schema.Struct({ itemId: Schema.String, cursor: Schema.NullOr(Schema.String) }),
      raw,
    );
    return activeClient(dependencies).itemChildren(input.itemId, input.cursor);
  });
  handle("library:set-watched", async (_event, raw) => {
    const input = decode(Schema.Struct({ itemId: Schema.String, completed: Schema.Boolean }), raw);
    return activeClient(dependencies).setWatched(input.itemId, input.completed);
  });
  handle("library:next-up", async (_event, raw) =>
    activeClient(dependencies).nextUp(decode(Schema.String, raw)),
  );
  handle("library:music", async (_event, raw) =>
    activeClient(dependencies).music(decode(MusicQuery, raw)),
  );
  handle("library:adjacent-episodes", async (_event, raw) =>
    activeClient(dependencies).adjacentEpisodes(decode(Schema.String, raw)),
  );
  handle("library:search", async (_event, raw) => {
    const input = decode(IpcLibrarySearch, raw);
    return activeClient(dependencies).search(input.query, input.libraryId, input.cursor);
  });
  handle("admin:listUsers", async () => activeClient(dependencies).users());
  handle("admin:createUser", async (_event, raw) =>
    activeClient(dependencies).createUser(
      decode(
        Schema.Struct({
          username: Schema.String,
          displayName: Schema.String,
          password: Schema.String,
          role: Schema.optional(UserRole),
          libraryAccess: Schema.optional(LibraryAccess),
          canDownload: Schema.optional(Schema.Boolean),
        }),
        raw,
      ),
    ),
  );
  handle("admin:updateUser", async (_event, raw) => {
    const input = decode(
      Schema.Struct({
        userId: Schema.String,
        displayName: Schema.optional(Schema.String),
        password: Schema.optional(Schema.String),
        role: Schema.optional(UserRole),
        libraryAccess: Schema.optional(LibraryAccess),
        isActive: Schema.optional(Schema.Boolean),
        canDownload: Schema.optional(Schema.Boolean),
      }),
      raw,
    );
    return activeClient(dependencies).updateUser(input.userId, input);
  });
  handle("admin:listLibraries", async () => activeClient(dependencies).adminLibraries());
  handle("admin:renameServer", async (_event, raw) => {
    const input = decode(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)), raw);
    const client = activeClient(dependencies);
    const serverId = dependencies.registry.active()?.serverId;
    const serverName = await client.renameServer(input);
    if (serverId !== undefined) await dependencies.registry.updateServerName(serverId, serverName);
  });
  handle("admin:transcodingSettings", async () => activeClient(dependencies).transcodingSettings());
  handle("admin:updateTranscodingSettings", async (_event, raw) =>
    activeClient(dependencies).updateTranscodingSettings(decode(TranscodingSettings, raw)),
  );
  handle("admin:metadataSettings", async () => activeClient(dependencies).metadataSettings());
  handle("admin:updateMetadataSettings", async (_event, raw) => {
    const input = decode(Schema.Struct({ tmdbApiKey: Schema.NullOr(Schema.String) }), raw);
    return activeClient(dependencies).updateMetadataSettings(input.tmdbApiKey);
  });
  handle("admin:createLibrary", async (_event, raw) =>
    activeClient(dependencies).createLibrary(
      decode(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          slug: Schema.String,
          kind: Schema.Literals(["movies", "shows", "music"]),
          root: Schema.optional(Schema.Struct({ id: Schema.String, path: Schema.String })),
        }),
        raw,
      ),
    ),
  );
  handle("admin:updateLibrary", async (_event, raw) => {
    const input = decode(
      Schema.Struct({
        libraryId: Schema.String,
        name: Schema.optional(Schema.String),
        slug: Schema.optional(Schema.String),
        kind: Schema.optional(Schema.Literals(["movies", "shows", "music"])),
        isEnabled: Schema.optional(Schema.Boolean),
      }),
      raw,
    );
    return activeClient(dependencies).updateLibrary(input.libraryId, input);
  });
  handle("admin:deleteLibrary", async (_event, raw) =>
    activeClient(dependencies).deleteLibrary(decode(Schema.String, raw)),
  );
  handle("admin:listRoots", async (_event, raw) =>
    activeClient(dependencies).libraryRoots(decode(Schema.String, raw)),
  );
  handle("admin:addRoot", async (_event, raw) =>
    activeClient(dependencies).addLibraryRoot(
      decode(
        Schema.Struct({
          id: Schema.String,
          libraryId: Schema.String,
          path: Schema.String,
          priority: Schema.Number,
        }),
        raw,
      ),
    ),
  );
  handle("admin:replaceRoot", async (_event, raw) =>
    activeClient(dependencies).replaceLibraryRoot(
      decode(
        Schema.Struct({
          id: Schema.String,
          libraryId: Schema.String,
          path: Schema.String,
          priority: Schema.Number,
          replacesRootId: Schema.String,
        }),
        raw,
      ),
    ),
  );
  handle("admin:listDirectory", async (_event, raw) =>
    activeClient(dependencies).directory(decode(Schema.NullOr(Schema.String), raw)),
  );
  handle("admin:deleteRoot", async (_event, raw) =>
    activeClient(dependencies).deleteLibraryRoot(decode(Schema.String, raw)),
  );
  handle("admin:startScan", async (_event, raw) => {
    const input = decode(
      Schema.Struct({
        libraryId: Schema.String,
        mode: Schema.Literals(["full", "incremental", "refresh"]),
      }),
      raw,
    );
    return activeClient(dependencies).startScan(input.libraryId, input.mode);
  });
  handle("admin:scanStatus", async (_event, raw) =>
    activeClient(dependencies).scanStatus(decode(Schema.String, raw)),
  );
  handle("admin:jobLog", async () => activeClient(dependencies).jobLog());
  handle("watch:state", async () => {
    watch.connect(activeClient(dependencies), activeConnectionId(dependencies));
    return watch.status;
  });
  handle("watch:retry", async () => watch.retry());
  handle("watch:action", async (_event, raw) => {
    watch.connect(activeClient(dependencies), activeConnectionId(dependencies));
    await watch.action(decode(WatchAction, raw));
    return watch.status;
  });
  handle("player:start-music", async (_event, raw) => {
    const input = decode(MusicStart, raw);
    if (watch.grouped || input.connectionId !== activeConnectionId(dependencies))
      throw new Error("Music playback is no longer available");
    await dependencies.player.start({
      ...input,
      client: playbackClient(dependencies),
      audioOnly: true,
    });
  });
  handle("player:stop-music", async () => dependencies.player.stop());
  handle("player:start", async (_event, raw) => {
    const input = decode(
      Schema.Struct({
        itemId: Schema.String,
        startAtSeconds: Schema.optional(Schema.Number),
        title: Schema.optional(Schema.String),
        replaces: Schema.optional(Schema.String),
      }),
      raw,
    );
    const result = await commands.start(
      input.itemId,
      input.startAtSeconds,
      input.title,
      input.replaces,
    );
    if (result === null) return null;
    const { grantToken: _grantToken, ...safe } = result;
    return safe;
  });
  handle("player:pause", async (_event, raw) => {
    const input = decode(Schema.Struct({ sessionId: Schema.String, paused: Schema.Boolean }), raw);
    return commands.pause(input.sessionId, input.paused);
  });
  handle("player:seek", async (_event, raw) => {
    const input = decode(
      Schema.Struct({ sessionId: Schema.String, positionSeconds: Schema.Number }),
      raw,
    );
    return commands.seek(input.sessionId, input.positionSeconds);
  });
  handle("player:frame-step", async (_event, raw) => {
    const input = decode(Schema.Struct({ sessionId: Schema.String, step: FrameStep }), raw);
    return commands.frameStep(input.sessionId, input.step);
  });
  handle("player:volume", async (_event, raw) => {
    const input = decode(
      Schema.Struct({ sessionId: Schema.String, volume: Schema.Number, muted: Schema.Boolean }),
      raw,
    );
    return dependencies.player.volume(input.sessionId, input.volume, input.muted);
  });
  let surfaceRevision = 0;
  handle("player:surface", async (_event, raw) => {
    const revision = ++surfaceRevision;
    const bounds = decode(Schema.NullOr(IpcPlayerSurfaceBounds), raw);
    await dependencies.player.setSurface(bounds);
    if (revision === surfaceRevision) {
      dependencies.overlay?.setVisible(bounds !== null);
      watch.setSurfaceReady(bounds !== null);
    }
    return { ok: true };
  });
  handle("player:select-audio", async (_event, raw) => {
    const input = decode(Schema.Struct({ sessionId: Schema.String, streamId: Schema.String }), raw);
    return dependencies.player.selectAudioStream(input.sessionId, input.streamId);
  });
  handle("player:select-quality", async (_event, raw) => {
    const input = decode(
      Schema.Struct({
        sessionId: Schema.String,
        choice: Schema.String.check(Schema.isMinLength(1)),
      }),
      raw,
    );
    return dependencies.player.selectQuality(input.sessionId, input.choice);
  });
  handle("player:select-subtitle", async (_event, raw) => {
    const input = decode(
      Schema.Struct({ sessionId: Schema.String, streamId: Schema.NullOr(Schema.String) }),
      raw,
    );
    return dependencies.player.selectSubtitleStream(input.sessionId, input.streamId);
  });
  handle("player:audio-output", async (_event, raw) => {
    const input = decode(Schema.Struct({ sessionId: Schema.String, output: AudioOutput }), raw);
    return dependencies.player.setAudioOutput(input.sessionId, input.output);
  });
  handle(
    "player:info",
    async (_event, raw): Promise<PlaybackInfo> => ({
      ...(await dependencies.player.info(decode(Schema.String, raw))),
      sync: watch.syncInfo(),
    }),
  );
  handle("player:super-resolution", () => dependencies.videoSettings.superResolution());
  handle("player:set-super-resolution", async (_event, raw) => {
    const enabled = await dependencies.videoSettings.setSuperResolution(
      decode(Schema.Boolean, raw),
    );
    dependencies.player.refreshSuperResolution();
    return enabled;
  });
  handle("player:state", async () => dependencies.player.getState());
  handle("player:timeline", async () => dependencies.player.playbackTimeline());
  handle("player:display", async (_event, raw) => {
    playerDisplay = decode(PlayerDisplay, raw);
    dependencies.overlay?.window.webContents.send("player:display", playerDisplay);
  });
  handle("player:display-state", async () => playerDisplay);
  handle("player:overlay-action", async (_event, raw) => {
    const action = decode(PlayerAction, raw);
    dependencies.window.webContents.send("player:overlay-action", action);
  });
  handle("player:fullscreen", async (_event, raw) => fullscreen(decode(Schema.Boolean, raw)));
  handle("player:fullscreen-state", async () => dependencies.window.isFullScreen());
  handle("player:stop", async () => {
    await watch.stop();
    return { ok: true };
  });
  handle("downloads:state", async () =>
    dependencies.downloads.state(dependencies.registry.active()?.connectionId ?? null),
  );
  handle("downloads:add", async (_event, raw) => {
    const itemIds = decode(Schema.Array(Schema.String).check(Schema.isMaxLength(500)), raw);
    const account = activeAccount(dependencies);
    for (const itemId of itemIds) await dependencies.downloads.add(account, itemId);
  });
  handle("downloads:remove", async (_event, raw) =>
    dependencies.downloads.remove(decode(Schema.String, raw)),
  );
  handle("downloads:pause", async (_event, raw) =>
    dependencies.downloads.pause(decode(Schema.String, raw)),
  );
  handle("downloads:resume", async (_event, raw) =>
    dependencies.downloads.resume(decode(Schema.String, raw)),
  );
  handle("downloads:keep", async (_event, raw) => {
    const input = decode(Schema.Struct({ id: Schema.String, keep: Schema.Boolean }), raw);
    dependencies.downloads.setKeep(input.id, input.keep);
  });
  handle("downloads:remove-all", async (_event, raw) => {
    const watchedOnly = decode(Schema.Boolean, raw);
    const connectionId = activeConnectionId(dependencies);
    await dependencies.downloads.removeMany(
      (download) =>
        download.connectionId === connectionId &&
        (!watchedOnly || (download.watchedAtMs !== null && !download.keep)),
    );
  });
  handle("downloads:clear-cache", async () => dependencies.downloads.clearCache());
  handle("downloads:update-settings", async (_event, raw) =>
    dependencies.downloads.updateSettings(decode(DownloadSettingsPatch, raw)),
  );
  handle("downloads:show-rule", async (_event, raw) => {
    const input = decode(
      Schema.Struct({
        showId: Schema.String,
        title: Schema.String,
        episodes: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
      }),
      raw,
    );
    await dependencies.downloads.setShowRule(
      activeAccount(dependencies),
      { id: input.showId, title: input.title },
      input.episodes,
    );
  });
  handle("downloads:artwork", async (_event, raw) =>
    dependencies.downloads.artwork(decode(Schema.String, raw)),
  );
  handle("app:versions", async () => ({
    client: app.getVersion(),
    mpv: { version: await bundledMpvVersion(process.resourcesPath, process.cwd()) },
  }));
  handle("updates:status", async () => dependencies.updates.status);
  handle("updates:download", () => dependencies.updates.download());
  handle("updates:install", async () => dependencies.updates.install());
  handle("updates:set-automatic", async (_event, automatic) =>
    dependencies.updates.setAutomatic(decode(Schema.Boolean, automatic)),
  );
};

export const unregisterIpcHandlers = (): void => {
  for (const name of registeredHandlers.splice(0)) ipcMain.removeHandler(name);
};
