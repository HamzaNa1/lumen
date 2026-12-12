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

/**
 * The player controls and their state, drawn over whatever surface the platform plays video on.
 * `display` is null until the application has said what is playing.
 */
export const PlayerView = ({
  display,
  onAction,
}: {
  readonly display: PlayerDisplay | null;
  readonly onAction: (action: PlayerAction) => void;
}): React.ReactElement => {
  const runtime = useRuntime();
  const { capabilities } = runtime;
  const nativeAudio = runtime.playback.nativeAudio;
  const [watchStatus] = useWatchStatus();
  const versions = useClientVersions();
  const waiting = waitingSummary(watchStatus.group);
  const [player, setPlayer] = useState<PlayerState | null>(null);
  const [trackActionError, setTrackActionError] = useState<string | null>(null);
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
  const [fullscreen, toggleFullscreen] = useFullscreen();
  const [controlsVisible, setControlsVisible] = useState(true);
  const [timeDisplay, setTimeDisplay] = useState<PlayerTimeDisplay>(readPlayerTimeDisplay);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const description = display?.description ?? null;
  const nextEpisode = description?.nextEpisode ?? null;
  const nextStill = useArtwork(nextEpisode?.artwork, ARTWORK_SIZE.card);
  const playingItemId = display?.itemId ?? null;
  const artwork = useArtwork(description?.artwork, ARTWORK_SIZE.page);
  // Until the item playing has drawn a frame, the surface holds nothing or the last frame of
  // what played before it, so its artwork covers it.
  const [framedItemId, setFramedItemId] = useState<string | null>(null);
  if (display?.loading === true && framedItemId !== null) setFramedItemId(null);
  else if (
    display?.loading === false &&
    player !== null &&
    player.itemId === playingItemId &&
    player.buffering === false &&
    player.awaitingInteraction !== true &&
    framedItemId !== playingItemId
  )
    setFramedItemId(playingItemId);
  const artworkUrl = display?.error == null && framedItemId !== playingItemId ? artwork : null;
  const show = display?.show ?? null;
  // Loaded with the player rather than with the drawer, which then has nothing to wait for.
  useShowEpisodes(show?.id ?? null);
  const [showDrawerOpen, setShowDrawerOpen] = useState(false);
  const showDrawerButton = useRef<HTMLButtonElement>(null);
  const closeShowDrawer = useCallback((): void => setShowDrawerOpen(false), []);
  const showDrawerVisible = showDrawerOpen && show !== null && playingItemId !== null;

  const revealControls = useCallback((): void => {
    setControlsVisible(true);
    if (hideTimer.current !== null) clearTimeout(hideTimer.current);
    const hideWhenIdle = (): void => {
      // Focus left behind by a click is not use: only the pointer, keyboard focus or an open menu is.
      const controlsInUse = document.querySelector(
        ":is(.media-player-header, .media-player-console):is(:hover, :has(:focus-visible), :has([data-popup-open]))",
      );
      if (controlsInUse !== null) hideTimer.current = setTimeout(hideWhenIdle, 1_000);
      else setControlsVisible(false);
    };
    hideTimer.current = setTimeout(hideWhenIdle, 3_000);
  }, []);

  const applyState = useCallback(
    (next: PlayerState | null): void => {
      if (next === null) {
        pendingVolume.current = null;
        pendingSeek.current = null;
        lastAudioState.current = null;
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
      setPlayer(merged);
    },
    [revealControls],
  );

  useEffect(() => {
    const onMove = (): void => revealControls();
    window.addEventListener("mousemove", onMove);
    const unsubscribeState = runtime.playback.onState(applyState);
    void runtime.playback
      .state()
      .then(applyState)
      .catch(() => undefined);
    return () => {
      window.removeEventListener("mousemove", onMove);
      unsubscribeState();
      if (hideTimer.current !== null) clearTimeout(hideTimer.current);
    };
  }, [applyState, revealControls, runtime]);

  useEffect(() => {
    if (display === null) return;
    if (display.loading) {
      pendingVolume.current = null;
      pendingSeek.current = null;
      lastAudioState.current = null;
      setPlayer(null);
      setTrackActionError(null);
    }
    revealControls();
  }, [display, revealControls]);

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
  useEffect(closeShowDrawer, [closeShowDrawer, playingItemId]);

  const trackAction = (action: (sessionId: string) => Promise<PlayerState>): void => {
    if (player === null) return;
    const sessionId = player.sessionId;
    const request = ++trackRequest.current;
    setTrackActionError(null);
    void action(sessionId).then(
      (state) => {
        if (currentSession.current === sessionId && trackRequest.current === request)
          setPlayer(state);
      },
      (cause: unknown) => {
        if (currentSession.current === sessionId && trackRequest.current === request)
          setTrackActionError(cause instanceof Error ? cause.message : "Could not change track");
      },
    );
  };

  const seek = (positionSeconds: number): void => {
    if (player === null) return;
    const { sessionId } = player;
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

  if (display === null) return <div className="player-overlay" />;

  return (
    <div className="player-overlay">
      <MediaPlayer
        trackMemoryError={player?.trackMemoryError ?? null}
        trackActionError={trackActionError}
        onRetryTrackMemory={() => trackAction((id) => runtime.playback.retryTrackMemory(id))}
        onDismissErrors={() => {
          setTrackActionError(null);
          if (player?.trackMemoryError != null)
            trackAction((id) => runtime.playback.dismissTrackMemoryError(id));
        }}
        onResetTrack={(kind) => trackAction((id) => runtime.playback.resetTrack(id, kind))}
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
                onToggle={() => setShowDrawerOpen((open) => !open)}
                buttonRef={showDrawerButton}
              />
            )}
          </div>
        }
        {...(description === null
          ? {}
          : { title: description.title, subtitle: description.context })}
        paused={player?.paused ?? true}
        loading={display.loading}
        error={display.error}
        position={player?.positionSeconds ?? 0}
        duration={player?.durationSeconds ?? display.duration}
        bufferedRanges={player?.bufferedRanges ?? []}
        downloadedRanges={player?.downloadedRanges ?? []}
        chapters={player?.chapters ?? []}
        volume={player?.volume ?? 100}
        muted={player?.muted ?? false}
        streams={player?.streams ?? []}
        selectedAudioStreamId={player?.selectedAudioStreamId ?? null}
        selectedSubtitleStreamId={player?.selectedSubtitleStreamId ?? null}
        loadingSubtitleStreamId={player?.loadingSubtitleStreamId ?? null}
        subtitleSelection={!player?.subtitlesUnavailable}
        {...(player?.trackPreferences === undefined
          ? {}
          : { defaultTracks: defaultTracks(player.streams, player.trackPreferences) })}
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
          if (player !== null)
            void runtime.playback
              .pause(player.sessionId, !player.paused)
              .then(setPlayer)
              .catch(() => undefined);
        }}
        onSeek={seek}
        onFrameStep={(step) => {
          if (player !== null)
            void runtime.playback
              .frameStep(player.sessionId, step)
              .then(setPlayer)
              .catch(() => undefined);
        }}
        onPrevious={() => {
          if (
            description?.hasPreviousEpisode === true &&
            (player?.positionSeconds ?? 0) < previousEpisodeWindowSeconds
          )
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
          trackAction((id) => runtime.playback.selectAudio(id, streamId))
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
