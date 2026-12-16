import { resolveQualityChoice } from "@lumen/client";
import {
  DEFAULT_QUALITY,
  defaultTracks,
  type PlayerAction,
  type PlayerDisplay,
  type PlayerState,
} from "@lumen/contracts";
import { MediaPlayer, type PlayerTimeDisplay } from "@lumen/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  PLAYER_TIME_DISPLAY_STORAGE_KEY,
  readPlayerTimeDisplay,
  writePlayerTimeDisplay,
} from "./playerTimeDisplay";
import { useRuntime } from "./Runtime";
import { ShowDrawer, ShowDrawerButton, useShowEpisodes } from "./ShowDrawer";
import { useFullscreen } from "./useFullscreen";
import { useClientVersions } from "./versions";
import { useWatchStatus, WatchGroups, waitingSummary } from "./WatchGroups";
import { ARTWORK_SIZE, useArtwork } from "./Workspace";
import "./player.css";

/** How far into an episode Previous still leads to the episode before it instead of restarting. */
const previousEpisodeWindowSeconds = 10;
/** Matches MediaPlayer's up-next notice threshold so the notice appears even while controls are hidden. */
const upNextThresholdSeconds = 30;

const sameHiddenState = (a: PlayerState, b: PlayerState, hasNext: boolean): boolean => {
  if (
    a.sessionId !== b.sessionId ||
    a.itemId !== b.itemId ||
    a.paused !== b.paused ||
    a.ended !== b.ended ||
    a.buffering !== b.buffering ||
    a.awaitingInteraction !== b.awaitingInteraction ||
    a.durationSeconds !== b.durationSeconds ||
    a.volume !== b.volume ||
    a.muted !== b.muted ||
    a.selectedAudioStreamId !== b.selectedAudioStreamId ||
    a.selectedSubtitleStreamId !== b.selectedSubtitleStreamId ||
    a.loadingSubtitleStreamId !== b.loadingSubtitleStreamId ||
    a.subtitlesUnavailable !== b.subtitlesUnavailable ||
    a.audioOutput !== b.audioOutput ||
    a.trackMemoryError !== b.trackMemoryError ||
    a.trackWarning !== b.trackWarning ||
    a.streams.length !== b.streams.length ||
    a.quality?.choice !== b.quality?.choice ||
    a.quality?.playing !== b.quality?.playing
  )
    return false;
  if (
    hasNext &&
    b.durationSeconds !== null &&
    b.durationSeconds - b.positionSeconds <= upNextThresholdSeconds
  )
    return false;
  return true;
};

export const PlayerView = ({
  display,
  onAction,
}: {
  readonly display: PlayerDisplay;
  readonly onAction: (action: PlayerAction) => void;
}): React.ReactElement => {
  const runtime = useRuntime();
  const { capabilities } = runtime;
  const nativeAudio = runtime.playback.nativeAudio;
  const [watchStatus] = useWatchStatus();
  const versions = useClientVersions();
  const waiting = waitingSummary(watchStatus.group);
  const [player, setPlayer] = useState<PlayerState | null>(null);
  const [pendingPause, setPendingPause] = useState<Pick<
    PlayerState,
    "sessionId" | "paused"
  > | null>(null);
  const local = pendingPause?.sessionId === player?.sessionId ? pendingPause : player;
  const shared = watchStatus.group?.playback;
  const paused =
    shared && shared.itemId === player?.itemId
      ? shared.paused && shared.waitingFor === undefined
      : (local?.paused ?? true);
  const [trackFailure, setTrackFailure] = useState<{ sessionId: string; message: string } | null>(
    null,
  );
  const trackActionError =
    trackFailure && trackFailure.sessionId === player?.sessionId ? trackFailure.message : null;
  const [pendingAudio, setPendingAudio] = useState<Pick<
    PlayerState,
    "sessionId" | "selectedAudioStreamId"
  > | null>(null);
  const defaults =
    player?.trackPreferences && defaultTracks(player.streams, player.trackPreferences);
  const trackRequest = useRef(0);
  const volumeRequest = useRef(0);
  const pendingVolume = useRef<{
    readonly request: number;
    readonly sessionId: string;
    readonly volume: number;
    readonly muted: boolean;
  } | null>(null);
  const seekRequest = useRef(0);
  // Players report the position they are leaving until a seek lands, so the target is shown.
  const pendingSeek = useRef<{
    readonly request: number;
    readonly sessionId: string;
    readonly positionSeconds: number;
  } | null>(null);
  const lastAudioState = useRef<{
    readonly sessionId: string;
    readonly volume: number;
    readonly muted: boolean;
  } | null>(null);
  const currentSession = useRef<string | null>(null);
  currentSession.current = player?.sessionId ?? null;
  const latestPlayer = useRef<PlayerState | null>(null);
  const committedPlayer = useRef<PlayerState | null>(null);
  committedPlayer.current = player;
  const [fullscreen, toggleFullscreen] = useFullscreen();
  const [controlsVisible, setControlsVisible] = useState(true);
  const [timeDisplay, setTimeDisplay] = useState<PlayerTimeDisplay>(readPlayerTimeDisplay);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keyboardFocus = useRef(false);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const description = display.description;
  const nextEpisode = description?.nextEpisode ?? null;
  const hasNextRef = useRef(nextEpisode !== null);
  hasNextRef.current = nextEpisode !== null;
  const nextStill = useArtwork(nextEpisode?.artwork, ARTWORK_SIZE.card);
  const playingItemId = display.itemId;
  const artwork = useArtwork(description?.artwork, ARTWORK_SIZE.page);
  // Until the item playing has drawn a frame, the surface holds nothing or the last frame of
  // what played before it, so its artwork covers it.
  const [framedItemId, setFramedItemId] = useState<string | null>(null);
  if (display.loading && framedItemId !== null) setFramedItemId(null);
  else if (
    !display.loading &&
    player !== null &&
    player.itemId === playingItemId &&
    player.buffering === false &&
    player.awaitingInteraction !== true &&
    framedItemId !== playingItemId
  )
    setFramedItemId(playingItemId);
  const artworkUrl = display.error === null && framedItemId !== playingItemId ? artwork : null;
  const show = display.show;
  // Loaded with the player rather than with the drawer, which then has nothing to wait for.
  useShowEpisodes(show?.id ?? null);
  const [showDrawerOpen, setShowDrawerOpen] = useState(false);
  const showDrawerButton = useRef<HTMLButtonElement>(null);
  const showDrawerVisible = showDrawerOpen && show !== null && playingItemId !== null;
  const uiVisible =
    controlsVisible ||
    showDrawerVisible ||
    display.loading ||
    display.error !== null ||
    player?.trackMemoryError != null ||
    trackActionError !== null ||
    framedItemId !== playingItemId;
  const uiVisibleRef = useRef(uiVisible);
  uiVisibleRef.current = uiVisible;

  const revealControls = useCallback((): void => {
    setControlsVisible(true);
    if (latestPlayer.current !== null && latestPlayer.current !== committedPlayer.current)
      setPlayer(latestPlayer.current);
    if (hideTimer.current !== null) clearTimeout(hideTimer.current);
    const hideWhenIdle = (): void => {
      // The first move hits the video. The toolbar revealed under a stationary pointer
      // can still lack :hover until another move.
      const point = pointer.current;
      const controls = ":is(.media-player-header, .media-player-console)";
      const overControls = point && document.elementFromPoint(point.x, point.y)?.closest(controls);
      const active = document.activeElement;
      const focused = active instanceof HTMLElement && active.closest(controls) ? active : null;
      if (
        overControls ||
        (focused && keyboardFocus.current) ||
        document.querySelector(`${controls} [data-popup-open]`)
      ) {
        hideTimer.current = setTimeout(hideWhenIdle, 1_000);
      } else {
        focused?.blur();
        setControlsVisible(false);
      }
    };
    hideTimer.current = setTimeout(hideWhenIdle, 3_000);
  }, []);

  const closeShowDrawer = useCallback(() => {
    setShowDrawerOpen(false);
    revealControls();
  }, [revealControls]);

  const applyState = useCallback(
    (next: PlayerState | null): void => {
      if (next === null) {
        pendingVolume.current = null;
        pendingSeek.current = null;
        lastAudioState.current = null;
        latestPlayer.current = null;
        setPlayer(null);
        return;
      }
      const pending = pendingVolume.current;
      const withVolume =
        pending !== null && pending.sessionId === next.sessionId
          ? { ...next, volume: pending.volume, muted: pending.muted }
          : next;
      if (pending !== null && pending.sessionId !== next.sessionId) pendingVolume.current = null;
      const seeking = pendingSeek.current;
      const merged =
        seeking !== null && seeking.sessionId === next.sessionId
          ? { ...withVolume, positionSeconds: seeking.positionSeconds, ended: false }
          : withVolume;
      if (seeking !== null && seeking.sessionId !== next.sessionId) pendingSeek.current = null;
      const previous = lastAudioState.current;
      if (
        previous !== null &&
        previous.sessionId === merged.sessionId &&
        (previous.volume !== merged.volume || previous.muted !== merged.muted)
      )
        revealControls();
      lastAudioState.current = {
        sessionId: merged.sessionId,
        volume: merged.volume,
        muted: merged.muted,
      };
      latestPlayer.current = merged;
      if (
        !uiVisibleRef.current &&
        committedPlayer.current !== null &&
        sameHiddenState(committedPlayer.current, merged, hasNextRef.current)
      )
        return;
      setPlayer(merged);
    },
    [revealControls],
  );

  useEffect(() => {
    // A restored window can move under a stationary mouse without a pointermove on the overlay.
    const activity = (event: MouseEvent) => {
      pointer.current =
        "pointerType" in event && event.pointerType === "touch"
          ? null
          : { x: event.clientX, y: event.clientY };
      revealControls();
    };
    const enter = (event: PointerEvent) => {
      if (!event.relatedTarget) activity(event);
    };
    const leave = () => {
      pointer.current = null;
    };
    const events = new AbortController();
    const options = { signal: events.signal, capture: true };
    window.addEventListener("pointerover", enter, options);
    window.addEventListener("pointermove", activity, options);
    window.addEventListener("pointerdown", activity, options);
    document.addEventListener("mouseenter", activity, { signal: events.signal });
    document.addEventListener("mouseleave", leave, { signal: events.signal });
    window.addEventListener("resize", revealControls, options);
    window.addEventListener("focus", revealControls, { signal: events.signal });
    return () => events.abort();
  }, [revealControls]);

  useEffect(() => {
    const unsubscribeState = runtime.playback.onState(applyState);
    void runtime.playback
      .state()
      .then(applyState)
      .catch(() => undefined);
    return () => {
      unsubscribeState();
      if (hideTimer.current !== null) clearTimeout(hideTimer.current);
    };
  }, [applyState, runtime]);

  useEffect(() => {
    if (display.loading) {
      pendingVolume.current = null;
      pendingSeek.current = null;
      lastAudioState.current = null;
      setPlayer(null);
      setTrackFailure(null);
    }
    revealControls();
  }, [display.loading, revealControls]);

  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === PLAYER_TIME_DISPLAY_STORAGE_KEY)
        setTimeDisplay(readPlayerTimeDisplay());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // The drawer belongs to what was playing when it was opened.
  // biome-ignore lint/correctness/useExhaustiveDependencies: closes whenever the item changes
  useEffect(() => setShowDrawerOpen(false), [playingItemId]);

  const trackAction = (
    action: (sessionId: string) => Promise<PlayerState>,
    audio?: string | null,
  ): void => {
    if (player === null) return;
    const sessionId = player.sessionId;
    const request = ++trackRequest.current;
    setTrackFailure(null);
    // A second # can arrive before the first selection reaches the renderer.
    const intent = audio === undefined ? null : { sessionId, selectedAudioStreamId: audio };
    if (intent) setPendingAudio(intent);
    const settled = action(sessionId).then(
      (state) => {
        if (currentSession.current === sessionId && trackRequest.current === request)
          setPlayer(state);
      },
      (cause: unknown) => {
        if (currentSession.current === sessionId && trackRequest.current === request)
          setTrackFailure({
            sessionId,
            message: cause instanceof Error ? cause.message : "Could not change track",
          });
      },
    );
    if (intent)
      void settled.then(() => setPendingAudio((current) => (current === intent ? null : current)));
  };

  const seek = (positionSeconds: number): void => {
    if (player === null) return;
    const { sessionId } = player;
    revealControls();
    const request = ++seekRequest.current;
    pendingSeek.current = { request, sessionId, positionSeconds };
    setPlayer({ ...player, positionSeconds, ended: false });
    // Only the latest seek settles the position; an earlier one would move it back.
    const settle = (): boolean => {
      if (pendingSeek.current?.request !== request) return false;
      pendingSeek.current = null;
      return true;
    };
    void runtime.playback.seek(sessionId, positionSeconds).then(
      (state) => {
        if (settle()) applyState(state);
      },
      () => {
        if (settle())
          void runtime.playback
            .state()
            .then(applyState)
            .catch(() => undefined);
      },
    );
  };

  return (
    <div
      className="player-overlay"
      onFocusCapture={(event) => {
        // A later playback shortcut can make a mouse-focused button match :focus-visible.
        keyboardFocus.current = event.target.matches(":focus-visible");
      }}
      data-subtitles-hidden={player?.selectedSubtitleStreamId == null ? "" : undefined}
    >
      <MediaPlayer
        trackMemoryError={player?.trackMemoryError ?? null}
        trackActionError={trackActionError}
        onRetryTrackMemory={() => trackAction((id) => runtime.playback.retryTrackMemory(id))}
        onDismissErrors={() => {
          setTrackFailure(null);
          if (player?.trackMemoryError != null)
            trackAction((id) => runtime.playback.dismissTrackMemoryError(id));
        }}
        onResetTrack={(kind) =>
          trackAction(
            (id) => runtime.playback.resetTrack(id, kind),
            kind === "audio" ? defaults?.audio : undefined,
          )
        }
        quality={player?.quality}
        onSelectQuality={(choice) =>
          trackAction((id) => runtime.playback.selectQuality(id, choice))
        }
        defaultQuality={
          player?.quality === undefined
            ? undefined
            : resolveQualityChoice(
                player.trackPreferences?.quality ?? DEFAULT_QUALITY,
                player.quality.options.filter((option) => option.id !== "original"),
                player.quality.options.some((option) => option.id === "original"),
              )
        }
        trackWarning={trackActionError === null ? (player?.trackWarning ?? null) : null}
        headerActions={
          <div className="media-player-header-actions">
            <WatchGroups placement="player" />
            {show === null ? null : (
              <ShowDrawerButton
                open={showDrawerVisible}
                onToggle={showDrawerVisible ? closeShowDrawer : () => setShowDrawerOpen(true)}
                buttonRef={showDrawerButton}
              />
            )}
          </div>
        }
        {...(description === null
          ? {}
          : { title: description.title, subtitle: description.context })}
        paused={paused}
        loading={display.loading}
        error={display.error}
        position={player?.positionSeconds ?? 0}
        getPosition={() => latestPlayer.current?.positionSeconds ?? player?.positionSeconds ?? 0}
        duration={player?.durationSeconds ?? display.duration}
        bufferedRanges={player?.bufferedRanges ?? []}
        downloadedRanges={player?.downloadedRanges ?? []}
        chapters={player?.chapters ?? []}
        volume={player?.volume ?? 100}
        muted={player?.muted ?? false}
        streams={player?.streams ?? []}
        selectedAudioStreamId={
          (pendingAudio?.sessionId === player?.sessionId ? pendingAudio : player)
            ?.selectedAudioStreamId ?? null
        }
        selectedSubtitleStreamId={player?.selectedSubtitleStreamId ?? null}
        loadingSubtitleStreamId={player?.loadingSubtitleStreamId ?? null}
        subtitleSelection={!player?.subtitlesUnavailable}
        {...(defaults === undefined ? {} : { defaultTracks: defaults })}
        audioOutput={player?.audioOutput ?? "stereo"}
        onAudioOutput={
          nativeAudio === null || !capabilities.nativeAudioOutput
            ? undefined
            : async (output) => {
                if (player === null) throw new Error("Playback is not active");
                setPlayer(await nativeAudio.output(player.sessionId, output));
              }
        }
        onPlaybackInfo={player === null ? undefined : () => runtime.playback.info(player.sessionId)}
        appVersion={versions.data?.client}
        buffering={player?.buffering === true || waiting !== undefined}
        {...(waiting === undefined ? {} : { bufferingMessage: waiting })}
        awaitingInteraction={player?.awaitingInteraction === true}
        onStartPlayback={() => void runtime.playback.allowPlayback().catch(() => undefined)}
        surfaceRef={surfaceRef}
        artworkUrl={artworkUrl}
        controlsVisible={
          controlsVisible ||
          showDrawerVisible ||
          display.loading ||
          display.error !== null ||
          player?.trackMemoryError != null ||
          trackActionError !== null
        }
        fullscreen={fullscreen}
        onBack={() => {
          void runtime.playback
            .stop()
            .catch(() => undefined)
            .then(() => {
              setPlayer(null);
              onAction("back");
            });
        }}
        onRetry={() => onAction("retry")}
        onFullscreen={toggleFullscreen}
        onPause={() => {
          if (player === null) return;
          revealControls();
          const { sessionId } = player;
          // Progress can report the old pause state while the click is still reaching the player.
          const intent = { sessionId, paused: !paused };
          if (!shared) setPendingPause(intent);
          void runtime.playback
            .pause(sessionId, intent.paused)
            .catch(async () => {
              const state = await runtime.playback.state().catch(() => null);
              if (state?.sessionId === sessionId && currentSession.current === sessionId)
                applyState(state);
            })
            .finally(() => {
              if (!shared) setPendingPause((pending) => (pending === intent ? null : pending));
            });
        }}
        onSeek={seek}
        onFrameStep={(step) => {
          revealControls();
          if (player !== null)
            void runtime.playback
              .frameStep(player.sessionId, step)
              .then(setPlayer)
              .catch(() => undefined);
        }}
        onPrevious={() => {
          const currentPos = latestPlayer.current?.positionSeconds ?? player?.positionSeconds ?? 0;
          if (description?.hasPreviousEpisode === true && currentPos < previousEpisodeWindowSeconds)
            onAction("previous-episode");
          else seek(0);
        }}
        next={
          nextEpisode === null
            ? undefined
            : {
                title: nextEpisode.title,
                context: nextEpisode.context,
                imageUrl: nextStill,
                onStart: () => onAction("next-episode"),
              }
        }
        onVolume={(volume, muted) => {
          if (player === null) return;
          revealControls();
          const sessionId = player.sessionId;
          const request = ++volumeRequest.current;
          pendingVolume.current = { request, sessionId, volume, muted };
          lastAudioState.current = { sessionId, volume, muted };
          setPlayer((current) =>
            current !== null && current.sessionId === sessionId
              ? { ...current, volume, muted }
              : current,
          );
          void runtime.playback.volume(sessionId, volume, muted).then(
            (state) => {
              if (pendingVolume.current?.request === request) {
                pendingVolume.current = null;
                if (currentSession.current === sessionId) setPlayer(state);
              }
            },
            () => {
              if (pendingVolume.current?.request === request) {
                pendingVolume.current = null;
                void runtime.playback
                  .state()
                  .then((state) => {
                    if (state === null) lastAudioState.current = null;
                    else
                      lastAudioState.current = {
                        sessionId: state.sessionId,
                        volume: state.volume,
                        muted: state.muted,
                      };
                    setPlayer(state);
                  })
                  .catch(() => undefined);
              }
            },
          );
        }}
        onSelectAudio={(streamId) =>
          trackAction((id) => runtime.playback.selectAudio(id, streamId), streamId)
        }
        onSelectSubtitle={(streamId) =>
          trackAction((id) => runtime.playback.selectSubtitle(id, streamId))
        }
        timeDisplay={timeDisplay}
        onToggleTimeDisplay={() => {
          const next: PlayerTimeDisplay = timeDisplay === "remaining" ? "duration" : "remaining";
          setTimeDisplay(next);
          writePlayerTimeDisplay(next);
        }}
      />
      {showDrawerVisible ? (
        <ShowDrawer
          show={show}
          currentItemId={playingItemId}
          returnFocus={showDrawerButton}
          onPlay={(episode) => onAction({ play: episode })}
          onClose={closeShowDrawer}
        />
      ) : null}
    </div>
  );
};
