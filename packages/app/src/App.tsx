import { MusicQueue } from "@lumen/client/runtime";
import type {
  AccountSummary,
  CatalogItem,
  PlayerAction,
  PlayerDisplay,
  PlayerState,
  WatchStatus,
} from "@lumen/contracts";
import { Button, Shell } from "@lumen/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Outlet, useMatches, useNavigate, useRouter } from "@tanstack/react-router";
import { CircleAlert, LoaderCircle, WifiOff, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppUpdateChanges } from "./AppUpdates";
import { ConnectPage, ReconnectingView } from "./ConnectPage";
import { useDownloadUpdates } from "./Downloads";
import { errorMessage } from "./format";
import { MiniPlayer } from "./music/MiniPlayer";
import { useRuntime } from "./Runtime";
import { Sidebar } from "./Sidebar";
import { usePlayingDescription } from "./usePlayingDescription";
import {
  ACCOUNTS_KEY,
  itemPage,
  refreshWatchProgress,
  WorkspaceContext,
  type WorkspaceValue,
} from "./Workspace";

export const App = (): React.ReactElement => {
  const runtime = useRuntime();
  const presentation = runtime.playback.presentation;
  const accountsQuery = useQuery({
    queryKey: ACCOUNTS_KEY,
    queryFn: () => runtime.accounts.list(),
  });
  const queryClient = useQueryClient();
  const accounts = accountsQuery.data?.accounts ?? [];
  const active =
    accounts.find((account) => account.connectionId === accountsQuery.data?.activeConnectionId) ??
    null;
  const connectionId = active?.connectionId ?? "";
  const serverId = active?.serverId;
  const userId = active?.userId;
  const scope = useMemo(
    () => (serverId && userId ? ([connectionId, serverId, userId] as const) : null),
    [connectionId, serverId, userId],
  );
  const music = useMemo(
    () =>
      new MusicQueue(runtime.playback, connectionId, () => {
        if (scope) void refreshWatchProgress(queryClient, scope);
      }),
    [runtime, queryClient, connectionId, scope],
  );
  useEffect(() => () => music.stop(), [music]);
  const navigate = useNavigate();
  const router = useRouter();
  // Follow the rendered matches rather than the pending location, so the shell and the player
  // page swap in the same commit and the player never renders inside the shell.
  const onPlayerRoute = useMatches({
    select: (matches) => matches.some((match) => match.routeId === "/player"),
  });
  const [playingItem, setPlayingItem] = useState<CatalogItem | null>(null);
  const [player, setPlayer] = useState<PlayerState | null>(null);
  const [playbackLoading, setPlaybackLoading] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [connectionsView, setConnectionsView] = useState<"starting" | "saved" | "add" | null>(
    "starting",
  );
  const [startupError, setStartupError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  /** The last server could not be reached, but its downloads can still be watched. */
  const [offline, setOffline] = useState(false);
  const [hasStartupDownloads, setHasStartupDownloads] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  useDownloadUpdates();
  useAppUpdateChanges();
  const startupAttempted = useRef(false);
  const startupAttemptId = useRef(0);
  const reconnectAttemptId = useRef(0);
  const [signInAccount, setSignInAccount] = useState<AccountSummary | null>(null);
  const startingItemId = useRef<string | null>(null);
  /** What the viewer was watching when they moved from it to another of its show's episodes. */
  const replacedItemId = useRef<string | null>(null);
  // Where to go when the viewer leaves the player.
  const returnTo = useRef("/");
  const leavingWatch = useRef(false);
  const watchRef = useRef<WatchStatus | null>(null);
  const [watchStatus, setWatchStatus] = useState<WatchStatus | null>(null);
  const activePlayer = useRef<PlayerState | null>(null);
  const wasOnPlayerRoute = useRef(onPlayerRoute);
  const onPlayerRouteRef = useRef(onPlayerRoute);
  onPlayerRouteRef.current = onPlayerRoute;
  const updatePlayer = useCallback((state: PlayerState | null): void => {
    activePlayer.current = state;
    setPlayer(state);
  }, []);

  useEffect(
    () =>
      runtime.watch.onState((status) => {
        if (status.group !== null) music.stop();
        const previous = watchRef.current;
        watchRef.current = status;
        setWatchStatus(status);
        if (
          status.group?.playback == null ||
          status.group.id !== previous?.group?.id ||
          status.group.revision !== previous?.group?.revision
        )
          leavingWatch.current = false;
        if (
          status.group?.playback != null &&
          status.connection === "connected" &&
          !leavingWatch.current
        ) {
          setPlayingItem(null);
          if (status.error !== null) {
            setPlaybackError(status.error);
            setPlaybackLoading(false);
          } else if (activePlayer.current?.itemId !== status.group.playback.itemId)
            setPlaybackLoading(true);
          if (activePlayer.current?.itemId !== status.group.playback.itemId) updatePlayer(null);
          if (!onPlayerRouteRef.current) {
            returnTo.current = router.state.location.href;
            void router.navigate({ to: "/player" });
          }
        }
        if (
          status.group !== null &&
          status.group.playback === null &&
          status.group.revision > 0 &&
          onPlayerRouteRef.current
        ) {
          void router.navigate({ href: returnTo.current, replace: true });
        }
      }),
    [router, updatePlayer, runtime, music],
  );

  useEffect(
    () =>
      runtime.accounts.onChange(
        () => void queryClient.invalidateQueries({ queryKey: ACCOUNTS_KEY }),
      ),
    [queryClient, runtime],
  );

  useEffect(
    () =>
      runtime.playback.onFailure((message) => {
        if (music.snapshot()) return music.fail(message);
        if (!onPlayerRouteRef.current) return;
        setPlaybackLoading(false);
        setPlaybackError(message);
      }),
    [runtime, music],
  );

  useEffect(() => {
    const receivePlayer = (state: PlayerState | null): void => {
      if (music.snapshot()) {
        music.onState(state);
        return;
      }
      const sharedPlayback = watchRef.current?.group?.playback;
      if (sharedPlayback != null && state !== null && state.itemId !== sharedPlayback.itemId)
        return;
      if (state !== null && watchRef.current?.group?.playback?.itemId === state.itemId) {
        setPlayingItem(null);
        setPlaybackLoading(false);
        setPlaybackError(null);
        updatePlayer(state);
      } else if (state !== null && !onPlayerRouteRef.current) {
        void runtime.playback.stop().catch(() => undefined);
        updatePlayer(null);
      } else updatePlayer(state);
    };
    const unsubscribe = runtime.playback.onState(receivePlayer);
    void runtime.playback
      .state()
      .then(receivePlayer)
      .catch(() => undefined);
    return unsubscribe;
  }, [updatePlayer, runtime, music]);
  const beginPlayback = useCallback(
    async (item: CatalogItem): Promise<void> => {
      if (startingItemId.current === item.id || activePlayer.current?.itemId === item.id) return;
      startingItemId.current = item.id;
      setPlaybackLoading(true);
      setPlaybackError(null);
      updatePlayer(null);
      try {
        await runtime.playback.start(
          item.id,
          item.resumePositionSeconds ?? undefined,
          item.title,
          replacedItemId.current ?? undefined,
        );
        if (music.snapshot() || watchRef.current?.group != null) return;
        if (!onPlayerRouteRef.current) {
          await runtime.playback.stop();
          updatePlayer(null);
          return;
        }
        const state = await runtime.playback.state();
        if (music.snapshot()) return;
        if (!onPlayerRouteRef.current) {
          await runtime.playback.stop();
          updatePlayer(null);
          return;
        }
        updatePlayer(state);
      } catch (cause) {
        if (!onPlayerRouteRef.current) return;
        setPlaybackError(errorMessage(cause, "Playback could not start"));
      } finally {
        startingItemId.current = null;
        if (onPlayerRouteRef.current) setPlaybackLoading(false);
      }
    },
    [updatePlayer, runtime, music],
  );
  const reportPlaybackError = useCallback((cause: unknown): void => {
    setPlaybackError(errorMessage(cause, "The in-app player surface could not be prepared"));
  }, []);
  const openItem = useCallback(
    (item: CatalogItem): void => {
      void navigate(itemPage(item));
    },
    [navigate],
  );
  const queuePlayback = useCallback(
    (item: CatalogItem): void => {
      if (item.kind === "show" || item.kind === "season") {
        openItem(item);
        return;
      }
      if (item.kind === "track" && watchRef.current?.group == null && !onPlayerRouteRef.current) {
        music.play([item], item);
        return;
      }
      music.stop();
      replacedItemId.current = null;
      setPlaybackError(null);
      setPlayingItem(item);
      if (!onPlayerRouteRef.current) returnTo.current = router.state.location.href;
      void navigate({ to: "/player" });
    },
    [navigate, openItem, router, music],
  );
  useEffect(() => {
    if (!accountsQuery.isSuccess || connectionsView !== "starting" || startupAttempted.current)
      return;
    startupAttempted.current = true;
    if (active === null) {
      setConnectionsView("saved");
      return;
    }
    const attempt = ++startupAttemptId.current;
    if (runtime.downloads !== null) {
      void runtime.downloads
        .state()
        .then((state) => {
          if (startupAttemptId.current !== attempt) return;
          setHasStartupDownloads(
            state.entries.some((entry) => entry.connectionId === active.connectionId),
          );
        })
        .catch(() => undefined);
    }
    void runtime.accounts
      .activate(active.connectionId)
      .then((result) => {
        if (startupAttemptId.current !== attempt) return;
        queryClient.setQueryData(ACCOUNTS_KEY, result);
        setConnected(true);
        setOffline(false);
        setConnectionsView(null);
      })
      .catch(async (cause) => {
        if (startupAttemptId.current !== attempt) return;
        const message = errorMessage(cause, "Could not open server");
        // A server out of reach still leaves its downloads: open those instead of the sign-in.
        const downloads =
          message.includes("Sign-in required") || runtime.downloads === null
            ? null
            : await runtime.downloads.state().catch(() => null);
        if (startupAttemptId.current !== attempt) return;
        if (downloads?.entries.some((entry) => entry.connectionId === active.connectionId)) {
          setOffline(true);
          setConnectionsView(null);
          void router.navigate({ to: "/downloads", replace: true });
          return;
        }
        setStartupError(message);
        setConnectionsView("saved");
      });
  }, [accountsQuery.isSuccess, active, connectionsView, queryClient, router, runtime]);
  const cancelStartup = useCallback((): void => {
    startupAttemptId.current += 1;
    void runtime.accounts.cancelActivate().catch(() => undefined);
    setStartupError(null);
    setConnectionsView("saved");
  }, [runtime]);
  const openOfflineDownloads = useCallback((): void => {
    startupAttemptId.current += 1;
    void runtime.accounts.cancelActivate().catch(() => undefined);
    setStartupError(null);
    setOffline(true);
    setConnectionsView(null);
    void router.navigate({ to: "/downloads", replace: true });
  }, [router, runtime]);
  const reconnect = useCallback((): void => {
    if (active === null) return;
    const attempt = ++reconnectAttemptId.current;
    setReconnecting(true);
    void runtime.accounts
      .activate(active.connectionId)
      .then(async (result) => {
        if (reconnectAttemptId.current !== attempt) return;
        queryClient.setQueryData(ACCOUNTS_KEY, result);
        setConnected(true);
        setOffline(false);
        await queryClient.invalidateQueries();
      })
      .catch((cause) => {
        if (reconnectAttemptId.current !== attempt) return;
        setPlaybackError(errorMessage(cause, "The server still can’t be reached"));
      })
      .finally(() => {
        if (reconnectAttemptId.current === attempt) setReconnecting(false);
      });
  }, [active, queryClient, runtime]);
  const cancelReconnect = useCallback((): void => {
    reconnectAttemptId.current += 1;
    setReconnecting(false);
    void runtime.accounts.cancelActivate().catch(() => undefined);
  }, [runtime]);
  // Everything cached or playing belongs to one account on one server. When that changes, none
  // of it may carry over: stop playback, drop requests still in flight, and forget the data.
  const previousScope = useRef(scope);
  useEffect(() => {
    const previous = previousScope.current;
    previousScope.current = scope;
    if (previous === null || previous.every((value, index) => value === scope?.[index])) return;
    if (scope === null) {
      setConnected(false);
      setOffline(false);
    }
    void queryClient.cancelQueries({ queryKey: previous });
    queryClient.removeQueries({ queryKey: previous });
    queryClient.getMutationCache().clear();
    updatePlayer(null);
    setPlayingItem(null);
    setPlaybackLoading(false);
    setPlaybackError(null);
    void runtime.playback.stop().catch(() => undefined);
    if (onPlayerRouteRef.current) void router.navigate({ to: "/", replace: true });
  }, [queryClient, router, runtime, scope, updatePlayer]);
  const playerUnavailable = player === null;
  useEffect(() => {
    const leavingPlayer = wasOnPlayerRoute.current && !onPlayerRoute;
    wasOnPlayerRoute.current = onPlayerRoute;
    if (!leavingPlayer || music.snapshot()) return;
    leavingWatch.current = true;
    updatePlayer(null);
    setPlayingItem(null);
    setPlaybackLoading(false);
    setPlaybackError(null);
    // The page playback started from can mount while the session is still stopping.
    // Refresh progress and next up once the stop request has finished.
    void runtime.playback
      .stop()
      .catch(() => undefined)
      .then(() => {
        if (active !== null)
          return refreshWatchProgress(queryClient, [
            active.connectionId,
            active.serverId,
            active.userId,
          ]);
      });
  }, [active, onPlayerRoute, queryClient, updatePlayer, runtime, music]);
  const watchPlayback = watchStatus?.group?.playback ?? null;
  // Leaving a watch group keeps what it played playing here, so the player still names it.
  const playingId = playingItem?.id ?? watchPlayback?.itemId ?? player?.itemId;
  const { description, show, adjacentEpisodes } = usePlayingDescription({
    runtime,
    scope,
    playingId: playingId ?? null,
    playingItem,
    watchPlayback,
  });
  const playerDisplay = useMemo<PlayerDisplay>(
    () => ({
      itemId: playingId ?? null,
      description,
      show,
      duration: playingItem?.durationMs == null ? null : Math.floor(playingItem.durationMs / 1_000),
      loading: playbackLoading,
      error: playerUnavailable ? playbackError : null,
    }),
    [description, show, playingId, playingItem, playerUnavailable, playbackLoading, playbackError],
  );
  useEffect(() => {
    if (onPlayerRoute && presentation.kind === "external") void presentation.display(playerDisplay);
  }, [onPlayerRoute, playerDisplay, presentation]);
  const playEpisode = useCallback((episode: CatalogItem, replaces: string): void => {
    replacedItemId.current = replaces;
    setPlaybackError(null);
    // Asking for an episode by its place in the show starts it over, wherever it was left.
    setPlayingItem({ ...episode, resumePositionSeconds: null });
  }, []);
  // An episode that plays through is followed by the next. In a watch group every member's
  // player gets there and asks; the group moves on for the first and ignores the rest.
  const nextEpisode = adjacentEpisodes?.next ?? null;
  useEffect(() => {
    if (player?.ended === true && player.itemId === playingId && nextEpisode !== null)
      playEpisode(nextEpisode, player.itemId);
  }, [nextEpisode, playEpisode, player, playingId]);
  const onPlayerAction = useCallback(
    (action: PlayerAction): void => {
      if (typeof action === "object") {
        // Asking for what is already playing must not restart it.
        if (action.play.id !== playingId) queuePlayback(action.play);
      }
      // Leaving the player route stops playback and clears its state.
      else if (action === "back" || action === "stop") {
        leavingWatch.current = true;
        void router.navigate({ href: returnTo.current, replace: true });
      } else if (action === "previous-episode" || action === "next-episode") {
        const episode =
          action === "next-episode" ? adjacentEpisodes?.next : adjacentEpisodes?.previous;
        if (episode != null && playingId != null) playEpisode(episode, playingId);
      } else if (playingItem !== null) void beginPlayback(playingItem);
      else if (watchRef.current?.group?.playback != null) {
        setPlaybackLoading(true);
        setPlaybackError(null);
        void runtime.watch.retry().catch(reportPlaybackError);
      }
    },
    [
      adjacentEpisodes,
      beginPlayback,
      playEpisode,
      playingId,
      playingItem,
      queuePlayback,
      reportPlaybackError,
      router,
      runtime,
    ],
  );
  useEffect(
    () => (presentation.kind === "external" ? presentation.onAction(onPlayerAction) : undefined),
    [onPlayerAction, presentation],
  );
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        void navigate({ to: "/search" }).then(() =>
          document.querySelector<HTMLInputElement>("#search-input")?.focus(),
        );
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate]);

  if (accountsQuery.isLoading)
    return (
      <div className="app-loading" role="status" aria-label="Loading Lumen">
        <LoaderCircle className="spinner" aria-hidden="true" size={22} />
      </div>
    );
  if (accountsQuery.isError)
    return (
      <ConnectPage
        initialError="Saved servers could not be loaded. Connect to a server to continue."
        onChanged={() => void queryClient.invalidateQueries({ queryKey: ACCOUNTS_KEY })}
      />
    );
  if (connectionsView === "starting" && active !== null)
    return (
      <ReconnectingView
        account={active}
        hasDownloads={hasStartupDownloads}
        onCancel={cancelStartup}
        onOpenDownloads={openOfflineDownloads}
      />
    );
  const hasSession = connected || offline;
  if (accounts.length === 0 || active === null || scope === null)
    return (
      <ConnectPage
        accounts={accounts}
        initialError={startupError ?? undefined}
        onChanged={(result) => {
          if (result !== undefined) queryClient.setQueryData(ACCOUNTS_KEY, result);
          setStartupError(null);
          setConnected(true);
          setOffline(false);
          setConnectionsView(null);
          void queryClient.invalidateQueries({ queryKey: ACCOUNTS_KEY });
        }}
        onRemoved={() => {
          setConnected(false);
          setOffline(false);
          void queryClient.invalidateQueries({ queryKey: ACCOUNTS_KEY });
        }}
      />
    );

  if (connectionsView !== null)
    return (
      <ConnectPage
        accounts={accounts}
        activeConnectionId={hasSession ? active.connectionId : undefined}
        initialError={startupError ?? undefined}
        initialShowAddServer={connectionsView === "add"}
        initialSignInAccount={signInAccount}
        onClose={
          hasSession
            ? () => {
                setSignInAccount(null);
                setConnectionsView(null);
              }
            : undefined
        }
        onChanged={(result) => {
          if (result !== undefined) queryClient.setQueryData(ACCOUNTS_KEY, result);
          setStartupError(null);
          setSignInAccount(null);
          setConnected(true);
          setOffline(false);
          setConnectionsView(null);
          void queryClient.invalidateQueries({ queryKey: ACCOUNTS_KEY });
        }}
        onRemoved={(removedId) => {
          if (removedId === active.connectionId) {
            setConnected(false);
            setOffline(false);
          }
          void queryClient.invalidateQueries({ queryKey: ACCOUNTS_KEY });
        }}
      />
    );

  const workspace = {
    music,
    grouped: watchStatus?.group != null,
    account: active,
    offline,
    scope,
    openItem,
    playItem: queuePlayback,
    openConnections: (view) => {
      music.stop();
      setSignInAccount(null);
      setConnectionsView(view);
    },
    watchPlayback: watchStatus?.group?.playback ?? null,
    playingItem,
    player,
    playbackLoading,
    playbackError,
    playerDisplay,
    onPlayerAction,
    beginPlayback,
    reportPlaybackError,
  } satisfies WorkspaceValue;

  return (
    <WorkspaceContext.Provider value={workspace}>
      {onPlayerRoute ? (
        <Outlet />
      ) : (
        <Shell
          footer={<MiniPlayer />}
          sidebar={
            <Sidebar
              account={active}
              accounts={accounts}
              scope={scope}
              offline={offline}
              onActivate={(id) => {
                music.stop();
                void runtime.accounts
                  .activate(id)
                  .then((result) => {
                    queryClient.setQueryData(ACCOUNTS_KEY, result);
                    setConnected(true);
                    setOffline(false);
                    return queryClient.invalidateQueries();
                  })
                  .catch((cause) => {
                    if (errorMessage(cause, "").includes("Sign-in required")) {
                      setSignInAccount(accounts.find((entry) => entry.connectionId === id) ?? null);
                      setConnectionsView("saved");
                    } else setPlaybackError(errorMessage(cause, "Could not open server"));
                  });
              }}
              onRemove={(id) => {
                if (id === active.connectionId) music.stop();
                void runtime.accounts
                  .remove(id)
                  .then(() => queryClient.invalidateQueries())
                  .catch((cause) => setPlaybackError(errorMessage(cause, "Could not sign out")));
              }}
              onAddServer={() => {
                music.stop();
                setSignInAccount(null);
                setConnectionsView("add");
              }}
            />
          }
        >
          {offline ? (
            <div className="offline-banner" role="status">
              <WifiOff aria-hidden="true" size={16} />
              <span>
                Can’t reach {active.serverName}. Your downloads still play; progress is saved when
                the server is back.
              </span>
              {reconnecting ? (
                <Button size="sm" onClick={cancelReconnect}>
                  Cancel
                </Button>
              ) : (
                <Button size="sm" onClick={reconnect}>
                  Try again
                </Button>
              )}
            </div>
          ) : null}
          <Outlet />
          {playbackError === null ? null : (
            <div className="toast" role="alert">
              <CircleAlert aria-hidden="true" size={17} />
              <span>{playbackError}</span>
              <Button
                variant="icon"
                size="sm"
                aria-label="Dismiss"
                onClick={() => setPlaybackError(null)}
              >
                <X aria-hidden="true" size={15} />
              </Button>
            </div>
          )}
        </Shell>
      )}
    </WorkspaceContext.Provider>
  );
};
