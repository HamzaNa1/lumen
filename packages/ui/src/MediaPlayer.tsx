import { Slider } from "@base-ui/react/slider";
import {
  type AudioOutput,
  type BufferedRange,
  type FrameStep,
  type MediaChapter,
  nextChapterStart,
  type PlayableStream,
  type PlaybackInfo,
  type PlayerQuality,
  previousChapterStart,
} from "@lumen/contracts";
import {
  Activity,
  ArrowLeft,
  Captions,
  CaptionsOff,
  Check,
  ChevronLeft,
  ChevronRight,
  FastForward,
  Gauge,
  LoaderCircle,
  Maximize,
  Minimize,
  Pause,
  Play,
  Rewind,
  Settings2,
  SkipBack,
  SkipForward,
  TriangleAlert,
  Volume2,
  VolumeX,
} from "lucide-react";
import { type ReactNode, type Ref, useEffect, useEffectEvent, useState } from "react";
import { Button } from "./Button";
import { SelectField } from "./Controls";
import { PlaybackInfoPanel } from "./PlaybackInfoPanel";
import {
  bufferedAheadLabel,
  formatEndsAt,
  formatPlayerTime,
  qualityBadge,
  qualityLabel,
  qualityOptionLabel,
  qualityPlayingLabel,
  streamLabels,
} from "./PlayerFormatting";
import { toggleMute } from "./playerVolume";
import { useClickGesture } from "./useClickGesture";
import { useNow } from "./useNow";
import { SEEK_STEP_SECONDS, usePlayerShortcuts } from "./usePlayerShortcuts";
import { useThrottledCallback } from "./useThrottledCallback";

/** How often a drag of the volume slider reaches the player. */
const volumeDragIntervalMs = 50;
/** How long before the end the viewer is told that what follows is about to play. */
const upNextNoticeSeconds = 30;

/** How long a click on the video waits for the second click that makes it a fullscreen toggle. */
const videoDoubleClickMs = 250;

/** Whether the right side of the timeline counts down what is left or shows the full length. */
export type PlayerTimeDisplay = "remaining" | "duration";

interface MediaPlayerProps {
  readonly headerActions?: ReactNode;
  readonly trackMemoryError?: string | null;
  readonly trackActionError?: string | null;
  readonly onResetTrack?: (kind: "audio" | "subtitle") => void;
  readonly onRetryTrackMemory?: () => void;
  /** The settings panel closed, so the errors it was showing are no longer wanted. */
  readonly onDismissErrors?: () => void;
  /** Left out while what is playing is still being described. */
  readonly title?: string;
  readonly subtitle?: string;
  readonly paused: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly position: number;
  readonly duration: number | null;
  readonly bufferedRanges: ReadonlyArray<BufferedRange>;
  /** What of the file is kept on this device, drawn apart from what is buffered. */
  readonly downloadedRanges?: ReadonlyArray<BufferedRange>;
  /** Ordered by start. With more than one, the viewer can step between them. */
  readonly chapters?: ReadonlyArray<MediaChapter>;
  readonly volume: number;
  readonly muted: boolean;
  readonly streams: ReadonlyArray<PlayableStream>;
  readonly selectedAudioStreamId: string | null;
  readonly selectedSubtitleStreamId: string | null;
  /**
   * The tracks the viewer's settings pick, marked in the menus; choosing one follows the settings
   * again. Left out where they are not known. A null subtitle means Off.
   */
  readonly defaultTracks?: { readonly audio: string | null; readonly subtitle: string | null };
  readonly audioOutput: AudioOutput;
  /** Omitted where the player does not control the audio device. */
  readonly onAudioOutput?: ((output: AudioOutput) => Promise<void>) | undefined;
  /** What the player reports about the playback in progress; omitted while nothing is playing. */
  readonly onPlaybackInfo?: (() => Promise<PlaybackInfo>) | undefined;
  /** The app's version, shown and copied with the playback info. */
  readonly appVersion?: string | null | undefined;
  readonly trackWarning?: string | null;
  readonly loadingSubtitleStreamId?: string | null;
  readonly subtitleSelection?: boolean;
  /** Playback stalled waiting for data. */
  readonly buffering?: boolean;
  /** Says what playback is waiting on, when that is something other than its own data. */
  readonly bufferingMessage?: string;
  /** Playback is held until the viewer asks for it; `onStartPlayback` is that request. */
  readonly awaitingInteraction?: boolean;
  readonly onStartPlayback?: () => void;
  readonly surfaceRef: Ref<HTMLDivElement>;
  /** Drawn over the video, hiding a blank or stale picture until what is playing has its own. */
  readonly artworkUrl?: string | null;
  readonly controlsVisible: boolean;
  readonly fullscreen: boolean;
  readonly onBack: () => void;
  /** Omitted where fullscreen is unavailable. */
  readonly onFullscreen?: (() => void) | undefined;
  readonly onRetry: () => void;
  /** Goes back to the start of what is playing, or to whatever comes before it. */
  readonly onPrevious: () => void;
  /**
   * What follows, omitted where nothing does. It plays by itself at the end, which the viewer is
   * told as that nears.
   */
  readonly next?:
    | {
        readonly title: string;
        /** Where it sits in what is playing, such as "S01E03"; empty where that is not known. */
        readonly context: string;
        readonly imageUrl: string | null;
        readonly onStart: () => void;
      }
    | undefined;
  readonly onPause: () => void;
  readonly onSeek: (positionSeconds: number) => void;
  /** Omitted where the player cannot step between frames. */
  readonly onFrameStep?: ((step: FrameStep) => void) | undefined;
  readonly onVolume: (volume: number, muted: boolean) => void;
  readonly onSelectAudio: (streamId: string) => void;
  readonly onToggleSubtitles?: (() => void) | undefined;
  readonly subtitlesHidden?: boolean;
  readonly onSelectSubtitle: (streamId: string | null) => void;
  /** Left out where the viewer has no quality to choose. */
  readonly quality?: PlayerQuality | undefined;
  /** "auto", "original", or a rendition id. */
  readonly onSelectQuality?: (choice: string) => void;
  /** The option the viewer's setting plays, which choosing makes the title follow it again. */
  readonly defaultQuality?: string | undefined;
  readonly timeDisplay?: PlayerTimeDisplay;
  readonly onToggleTimeDisplay?: () => void;
}

const markDefault = (label: string, isDefault: boolean): string =>
  isDefault ? `${label} · Default` : label;

/** The original file sits above a rule, apart from Auto and the qualities the server converts. */
const QualityMenu = ({
  quality,
  defaultQuality,
  onChoose,
}: {
  readonly quality: PlayerQuality;
  readonly defaultQuality: string | undefined;
  readonly onChoose: (choice: string) => void;
}): React.ReactElement => {
  const item = (option: {
    readonly id: string;
    readonly label: string;
    readonly detail: string | null;
    readonly kbps: number | null;
  }) => {
    const detail = [option.detail, option.id === defaultQuality ? "Default" : null]
      .filter((part) => part !== null)
      .join(" · ");
    const checked = quality.choice === option.id;
    const measured = quality.measuredKbps;
    return (
      <button
        key={option.id}
        type="button"
        role="menuitemradio"
        aria-checked={checked}
        className="media-player-quality-option"
        onClick={() => onChoose(option.id)}
      >
        <span className="media-player-quality-check">
          {checked ? <Check aria-hidden="true" size={16} /> : null}
        </span>
        <span className="media-player-quality-name">
          {option.label}
          {detail === "" ? null : <small>{detail}</small>}
        </span>
        {option.kbps !== null && measured !== null && option.kbps > measured * 0.9 ? (
          <span className="media-player-quality-warning">May buffer</span>
        ) : null}
      </button>
    );
  };
  const original = quality.options.find((option) => option.id === "original");
  const converted = quality.options.filter((option) => option.id !== "original");
  return (
    <div role="menu" aria-label="Quality">
      {original === undefined ? null : (
        <>
          {item({
            id: original.id,
            label: "Original",
            detail: original.height === null ? null : `${original.height}p`,
            kbps: original.kbps,
          })}
          {converted.length === 0 ? null : <hr className="media-player-quality-separator" />}
        </>
      )}
      {converted.length === 0 ? null : (
        <>
          {item({
            id: "auto",
            label: "Auto",
            detail: quality.choice === "auto" ? qualityPlayingLabel(quality) : null,
            kbps: null,
          })}
          {converted.map((option) =>
            item({
              id: option.id,
              label: qualityOptionLabel(option),
              detail: null,
              kbps: option.kbps,
            }),
          )}
        </>
      )}
    </div>
  );
};

/** Stretches of the timeline drawn on the seek bar, such as what is buffered. */
const timelineRanges = ({
  className,
  ranges,
  duration,
}: {
  readonly className: string;
  readonly ranges: ReadonlyArray<BufferedRange>;
  readonly duration: number | null;
}): ReadonlyArray<React.ReactElement | null> =>
  duration === null || duration <= 0
    ? []
    : ranges.map(({ startSeconds, endSeconds }) => {
        const start = Math.min(duration, Math.max(0, startSeconds));
        const end = Math.min(duration, Math.max(0, endSeconds));
        return end > start ? (
          <span
            key={`${startSeconds}-${endSeconds}`}
            className={className}
            style={{
              left: `${(start / duration) * 100}%`,
              width: `${((end - start) / duration) * 100}%`,
            }}
            aria-hidden="true"
          />
        ) : null;
      });

export const MediaPlayer = ({
  headerActions,
  trackMemoryError,
  trackActionError,
  onResetTrack,
  onRetryTrackMemory,
  onDismissErrors,
  title,
  subtitle,
  paused,
  loading,
  error,
  position,
  duration,
  bufferedRanges,
  downloadedRanges = [],
  chapters = [],
  volume,
  muted,
  streams,
  selectedAudioStreamId,
  selectedSubtitleStreamId,
  defaultTracks,
  audioOutput,
  onAudioOutput,
  onPlaybackInfo,
  appVersion,
  trackWarning = null,
  loadingSubtitleStreamId = null,
  subtitleSelection = true,
  buffering = false,
  bufferingMessage,
  awaitingInteraction = false,
  onStartPlayback,
  surfaceRef,
  artworkUrl = null,
  controlsVisible,
  fullscreen,
  onBack,
  onFullscreen,
  onRetry,
  onPrevious,
  next,
  onPause,
  onSeek,
  onFrameStep,
  onVolume,
  onSelectAudio,
  onToggleSubtitles,
  subtitlesHidden,
  onSelectSubtitle,
  quality,
  onSelectQuality,
  defaultQuality,
  timeDisplay = "remaining",
  onToggleTimeDisplay,
}: MediaPlayerProps): React.ReactElement => {
  const [seekPreview, setSeekPreview] = useState<number | null>(null);
  // How far along the timeline the pointer rests, from 0 at its start to 1 at its end.
  const [timelineHover, setTimelineHover] = useState<number | null>(null);
  const [volumePreview, setVolumePreview] = useState<number | null>(null);
  const [settingsRequested, setSettingsOpen] = useState(false);
  const settingsError = trackActionError != null || trackMemoryError != null;
  const settingsOpen = settingsRequested || settingsError;
  const [settingsView, setSettingsView] = useState<"main" | "quality">("main");
  // Stays open while the controls hide, so it can be read over the video.
  const [infoOpen, setInfoOpen] = useState(false);
  const [audioOutputError, setAudioOutputError] = useState<string | null>(null);
  const [changingAudioOutput, setChangingAudioOutput] = useState(false);
  const audioStreams = streams.filter((stream) => stream.kind === "audio");
  const subtitleStreams = streams.filter((stream) => stream.kind === "subtitle");
  const audioLabels = streamLabels(audioStreams);
  const subtitleLabels = streamLabels(subtitleStreams);
  const qualityChoices = quality !== undefined && quality.options.length > 0 ? quality : null;
  const badge = qualityChoices === null ? null : qualityBadge(qualityChoices);
  const timelineEnd = duration ?? Math.max(position, 1);
  const seekValue = Math.min(seekPreview ?? position, timelineEnd);
  const volumeValue = volumePreview ?? volume;
  const onVolumeDrag = useThrottledCallback(onVolume, volumeDragIntervalMs);
  const remaining = duration === null ? null : Math.max(0, duration - seekValue);
  // A paused player still finishes later with every second that passes.
  const now = useNow(1_000);
  // Nothing is playing yet (or anymore), so the transport controls have nothing to act on.
  const inactive = loading || error !== null;
  const seekable = !inactive && duration !== null && duration > 0;
  // What is left to play, while that is little enough for what follows to be announced.
  const upNextIn =
    inactive || next === undefined || duration === null || duration - position > upNextNoticeSeconds
      ? null
      : Math.max(0, duration - position);
  const upNextSeconds = upNextIn === null ? null : Math.max(1, Math.ceil(upNextIn));
  const chapterSteps = chapters.length > 1;
  const previousChapter = seekable ? previousChapterStart(chapters, position) : null;
  const nextChapter = seekable ? nextChapterStart(chapters, position) : null;
  const status =
    error !== null
      ? "error"
      : loading
        ? "loading"
        : awaitingInteraction
          ? "blocked"
          : buffering
            ? "buffering"
            : "ready";
  const closeSettings = (): void => {
    if (!settingsOpen) return;
    setSettingsOpen(false);
    setSettingsView("main");
    setAudioOutputError(null);
    onDismissErrors?.();
  };
  const toggleInfo = () => {
    setInfoOpen((open) => !open);
    closeSettings();
  };
  const selectAudio = (id: string) => {
    if (onResetTrack && defaultTracks?.audio === id) onResetTrack("audio");
    else onSelectAudio(id);
  };
  const selectSubtitle = (id: string | null) => {
    if (onResetTrack && defaultTracks?.subtitle === id) onResetTrack("subtitle");
    else onSelectSubtitle(id);
  };
  const seekBy = usePlayerShortcuts({
    enabled: !inactive,
    paused,
    position,
    duration,
    volume,
    muted,
    onToggleInfo: toggleInfo,
    onCycleAudio: () => {
      if (audioStreams.length < 2) return;
      const index = audioStreams.findIndex((stream) => stream.id === selectedAudioStreamId);
      const next = audioStreams[(index + 1) % audioStreams.length];
      if (next) selectAudio(next.id);
    },
    onSubtitle: (action) => {
      if (!subtitleStreams.length || loadingSubtitleStreamId !== null) return;
      const ids = subtitleStreams.map((stream) => stream.id);
      if (action === "toggle") {
        onToggleSubtitles?.();
        return;
      }
      const choices = [null, ...ids];
      const index = choices.indexOf(selectedSubtitleStreamId);
      const delta = action === "next" ? 1 : -1;
      selectSubtitle(choices[(index + delta + choices.length) % choices.length] ?? null);
    },
    onEscape: settingsOpen
      ? closeSettings
      : infoOpen
        ? () => setInfoOpen(false)
        : fullscreen
          ? onFullscreen
          : undefined,
    onFullscreen,
    onPause,
    onSeek,
    onFrameStep,
    onVolume,
  });

  const onVideoClick = useClickGesture(onPause, () => onFullscreen?.(), videoDoubleClickMs);

  const closeSettingsWithControls = useEffectEvent(closeSettings);
  useEffect(() => {
    // The settings panel is part of the controls, so it goes away with them.
    if (!controlsVisible) closeSettingsWithControls();
  }, [controlsVisible]);

  return (
    <section
      className={`media-player${controlsVisible ? " controls-visible" : ""}`}
      aria-label="Media player"
      data-status={status}
    >
      <header className="media-player-header" inert={!controlsVisible}>
        <Button variant="icon" onClick={onBack} aria-label="Back">
          <ArrowLeft aria-hidden="true" size={21} />
        </Button>
        <div className="media-player-title">
          {title === undefined ? null : <h1>{title}</h1>}
          {subtitle === undefined || subtitle === "" ? null : <p>{subtitle}</p>}
        </div>
        {headerActions}
      </header>

      <div className="media-player-frame">
        <div className="media-player-surface" ref={surfaceRef}>
          {artworkUrl === null ? null : (
            <img className="media-player-artwork" src={artworkUrl} alt="" />
          )}
          {/* Pointer-only: the console's play button and the Space shortcut cover the keyboard. */}
          <div
            className="media-player-video-hit-target"
            aria-hidden="true"
            onClick={() => {
              if (settingsOpen) closeSettings();
              else if (!inactive) {
                if (onFullscreen === undefined) onPause();
                else onVideoClick();
              }
            }}
          />
          <div className="media-player-placeholder">
            {error !== null ? (
              <>
                <TriangleAlert aria-hidden="true" size={24} />
                <strong>Playback failed</strong>
                <span>{error}</span>
                <Button variant="primary" onClick={onRetry}>
                  Try again
                </Button>
              </>
            ) : loading ? (
              <>
                <LoaderCircle className="spinner" aria-hidden="true" size={26} />
                <span>Starting playback…</span>
              </>
            ) : awaitingInteraction ? (
              <>
                <strong>Ready to play</strong>
                <span>Your browser needs a click before it can start playback.</span>
                <Button variant="primary" onClick={onStartPlayback}>
                  <Play aria-hidden="true" size={16} fill="currentColor" strokeWidth={0} />
                  Play
                </Button>
              </>
            ) : buffering ? (
              bufferingMessage === undefined ? (
                <LoaderCircle className="spinner" aria-label="Buffering" size={26} />
              ) : (
                <>
                  <LoaderCircle className="spinner" aria-hidden="true" size={26} />
                  <span role="status">{bufferingMessage}</span>
                </>
              )
            ) : null}
          </div>
        </div>

        {infoOpen ? (
          <PlaybackInfoPanel
            load={onPlaybackInfo}
            bufferedAhead={bufferedAheadLabel(position, duration, bufferedRanges)}
            appVersion={appVersion}
            onClose={() => setInfoOpen(false)}
          />
        ) : null}

        {next === undefined || upNextIn === null || upNextSeconds === null ? null : (
          <aside className="media-player-up-next" aria-label="Up next">
            {next.imageUrl === null ? null : <img src={next.imageUrl} alt="" />}
            <div className="media-player-up-next-body">
              <span className="media-player-up-next-label">
                Up next{next.context === "" ? "" : ` · ${next.context}`}
              </span>
              <strong>{next.title}</strong>
              <div className="media-player-up-next-actions">
                <Button variant="primary" size="sm" onClick={next.onStart}>
                  <Play aria-hidden="true" size={12} fill="currentColor" strokeWidth={0} />
                  Start now
                </Button>
                <span>
                  Plays in {upNextSeconds} {upNextSeconds === 1 ? "second" : "seconds"}
                </span>
              </div>
            </div>
            <span
              className="media-player-up-next-progress"
              style={{ width: `${(1 - upNextIn / upNextNoticeSeconds) * 100}%` }}
              aria-hidden="true"
            />
          </aside>
        )}

        <div className="media-player-console" inert={!controlsVisible}>
          <div className="media-player-progress">
            <span className="media-player-time">{formatPlayerTime(seekValue)}</span>
            <Slider.Root
              className="media-player-timeline"
              thumbAlignment="edge"
              min={0}
              max={timelineEnd}
              value={seekValue}
              disabled={!seekable}
              onValueChange={setSeekPreview}
              onValueCommitted={(value) => {
                setSeekPreview(null);
                onSeek(value);
              }}
            >
              <Slider.Label className="sr-only">Playback position</Slider.Label>
              <Slider.Control
                className="media-slider-control"
                onPointerMove={(event) => {
                  const { left, width } = event.currentTarget.getBoundingClientRect();
                  setTimelineHover(
                    width > 0 ? Math.min(1, Math.max(0, (event.clientX - left) / width)) : null,
                  );
                }}
                onPointerLeave={() => setTimelineHover(null)}
              >
                {seekable && timelineHover !== null ? (
                  <span
                    className="media-player-timeline-hover"
                    style={{ left: `${timelineHover * 100}%` }}
                    aria-hidden="true"
                  >
                    {formatPlayerTime(timelineHover * timelineEnd)}
                  </span>
                ) : null}
                <Slider.Track className="media-slider-track">
                  {timelineRanges({
                    className: "media-slider-downloaded",
                    ranges: downloadedRanges,
                    duration,
                  })}
                  {timelineRanges({
                    className: "media-slider-buffered",
                    ranges: bufferedRanges,
                    duration,
                  })}
                  <Slider.Indicator className="media-slider-indicator" />
                  {duration === null || duration <= 0
                    ? null
                    : chapters
                        .filter(({ startSeconds }) => startSeconds > 0 && startSeconds < duration)
                        .map(({ startSeconds }) => (
                          <span
                            key={startSeconds}
                            className="media-slider-marker"
                            style={{ left: `${(startSeconds / duration) * 100}%` }}
                            aria-hidden="true"
                          />
                        ))}
                  <Slider.Thumb
                    className="media-slider-thumb"
                    onKeyDown={(event) => {
                      // Base UI steps a second per arrow; the timeline seeks as the shortcuts do.
                      if (
                        (event.key !== "ArrowLeft" && event.key !== "ArrowRight") ||
                        event.altKey ||
                        event.ctrlKey ||
                        event.metaKey ||
                        event.shiftKey
                      )
                        return;
                      event.preventDefault();
                      seekBy(event.key === "ArrowLeft" ? -SEEK_STEP_SECONDS : SEEK_STEP_SECONDS);
                    }}
                  />
                </Slider.Track>
              </Slider.Control>
            </Slider.Root>
            <button
              type="button"
              className="media-player-time media-player-remaining"
              disabled={duration === null || onToggleTimeDisplay === undefined}
              onClick={onToggleTimeDisplay}
              aria-label={
                timeDisplay === "duration" ? "Show remaining time" : "Show total duration"
              }
            >
              {duration === null || remaining === null
                ? "--:--"
                : timeDisplay === "duration"
                  ? formatPlayerTime(duration)
                  : `-${formatPlayerTime(remaining)}`}
            </button>
          </div>

          <div className="media-player-toolbar">
            <div className="media-player-transport">
              <Button variant="icon" disabled={inactive} onClick={onPrevious} aria-label="Previous">
                <SkipBack aria-hidden="true" size={19} fill="currentColor" />
              </Button>
              {chapterSteps ? (
                <Button
                  variant="icon"
                  disabled={previousChapter === null}
                  onClick={() => {
                    if (previousChapter !== null) onSeek(previousChapter);
                  }}
                  aria-label="Previous chapter"
                >
                  <Rewind aria-hidden="true" size={19} fill="currentColor" />
                </Button>
              ) : null}
              <Button
                className="media-player-play"
                variant="icon"
                disabled={inactive}
                onClick={onPause}
                aria-label={paused ? "Resume playback" : "Pause playback"}
              >
                {paused ? (
                  <Play aria-hidden="true" size={22} fill="currentColor" strokeWidth={0} />
                ) : (
                  <Pause aria-hidden="true" size={22} fill="currentColor" strokeWidth={0} />
                )}
              </Button>
              {chapterSteps ? (
                <Button
                  variant="icon"
                  disabled={nextChapter === null}
                  onClick={() => {
                    if (nextChapter !== null) onSeek(nextChapter);
                  }}
                  aria-label="Next chapter"
                >
                  <FastForward aria-hidden="true" size={19} fill="currentColor" />
                </Button>
              ) : null}
              {next === undefined ? null : (
                <Button
                  variant="icon"
                  disabled={inactive}
                  onClick={next.onStart}
                  aria-label="Next episode"
                >
                  <SkipForward aria-hidden="true" size={19} fill="currentColor" />
                </Button>
              )}
            </div>
            {inactive || remaining === null ? null : (
              <span className="media-player-ends-at">{formatEndsAt(remaining, now)}</span>
            )}
            <div className="media-player-actions">
              <div className="media-player-volume">
                <Button
                  variant="icon"
                  disabled={inactive}
                  onClick={() => {
                    const next = toggleMute(volume, muted);
                    onVolume(next.volume, next.muted);
                  }}
                  aria-label={muted || volumeValue === 0 ? "Unmute" : "Mute"}
                >
                  {muted || volumeValue === 0 ? (
                    <VolumeX aria-hidden="true" size={19} />
                  ) : (
                    <Volume2 aria-hidden="true" size={19} />
                  )}
                </Button>
                <Slider.Root
                  className="volume-slider"
                  thumbAlignment="edge"
                  min={0}
                  max={100}
                  value={volumeValue}
                  disabled={inactive}
                  onValueChange={(value) => {
                    setVolumePreview(value);
                    onVolumeDrag(value, value === 0);
                  }}
                  onValueCommitted={(value) => {
                    onVolumeDrag.cancel();
                    setVolumePreview(null);
                    onVolume(value, value === 0);
                  }}
                >
                  <Slider.Label className="sr-only">Volume</Slider.Label>
                  <Slider.Control className="media-slider-control">
                    <Slider.Track className="media-slider-track">
                      <Slider.Indicator className="media-slider-indicator" />
                      <Slider.Thumb className="media-slider-thumb" />
                    </Slider.Track>
                  </Slider.Control>
                </Slider.Root>
              </div>
              {onToggleSubtitles ? (
                <Button
                  variant="icon"
                  disabled={inactive}
                  aria-label={subtitlesHidden ? "Show subtitles" : "Hide subtitles"}
                  aria-keyshortcuts="V"
                  title={subtitlesHidden ? "Show subtitles (V)" : "Hide subtitles (V)"}
                  onClick={onToggleSubtitles}
                >
                  {subtitlesHidden ? (
                    <CaptionsOff aria-hidden="true" size={20} />
                  ) : (
                    <Captions aria-hidden="true" size={20} />
                  )}
                </Button>
              ) : null}
              <div className="media-player-settings">
                <Button
                  variant="icon"
                  aria-label="Playback settings"
                  aria-expanded={settingsOpen}
                  aria-controls="media-player-settings-panel"
                  onClick={() => (settingsOpen ? closeSettings() : setSettingsOpen(true))}
                >
                  <Settings2 aria-hidden="true" size={19} />
                  {badge === null ? null : (
                    <span className="media-player-quality-badge" aria-hidden="true">
                      {badge}
                    </span>
                  )}
                </Button>
                {settingsOpen &&
                !settingsError &&
                settingsView === "quality" &&
                qualityChoices !== null ? (
                  <div
                    className="media-player-settings-panel media-player-quality-panel"
                    id="media-player-settings-panel"
                  >
                    <div className="media-player-quality-header">
                      <Button
                        variant="icon"
                        aria-label="Back to settings"
                        onClick={() => setSettingsView("main")}
                      >
                        <ChevronLeft aria-hidden="true" size={18} />
                      </Button>
                      <strong>Quality</strong>
                    </div>
                    <QualityMenu
                      quality={qualityChoices}
                      defaultQuality={defaultQuality}
                      onChoose={(choice) => {
                        onSelectQuality?.(choice);
                        closeSettings();
                      }}
                    />
                  </div>
                ) : settingsOpen ? (
                  <div className="media-player-settings-panel" id="media-player-settings-panel">
                    {qualityChoices === null ? null : (
                      <button
                        type="button"
                        className="media-player-quality-row"
                        onClick={() => setSettingsView("quality")}
                      >
                        <Gauge aria-hidden="true" size={16} />
                        <span>Quality</span>
                        <span className="media-player-quality-value">
                          {qualityLabel(qualityChoices)}
                        </span>
                        <ChevronRight aria-hidden="true" size={16} />
                      </button>
                    )}
                    {trackWarning === null ? null : (
                      <div className="media-player-settings-warning" role="note">
                        <TriangleAlert aria-hidden="true" size={16} />
                        <p>{trackWarning}</p>
                      </div>
                    )}
                    {onAudioOutput === undefined ? null : (
                      <SelectField
                        label="Audio output"
                        modal={false}
                        disabled={inactive || changingAudioOutput}
                        value={audioOutput}
                        options={[
                          { value: "stereo", label: "Stereo (speakers / headphones)" },
                          { value: "auto-safe", label: "Automatic (system layout)" },
                        ]}
                        onValueChange={(value) => {
                          if (value !== "stereo" && value !== "auto-safe") return;
                          setAudioOutputError(null);
                          setChangingAudioOutput(true);
                          void onAudioOutput(value)
                            .catch(() => setAudioOutputError("Could not change audio output."))
                            .finally(() => setChangingAudioOutput(false));
                        }}
                      />
                    )}
                    {audioStreams.length > 0 ? (
                      <SelectField
                        label="Audio track"
                        modal={false}
                        value={selectedAudioStreamId}
                        disabled={inactive}
                        options={audioStreams.map((stream, index) => ({
                          value: stream.id,
                          label: markDefault(
                            audioLabels[index] ?? "",
                            defaultTracks?.audio === stream.id,
                          ),
                        }))}
                        onValueChange={selectAudio}
                      />
                    ) : null}
                    {subtitleStreams.length > 0 ? (
                      <SelectField
                        label="Subtitles"
                        modal={false}
                        value={loadingSubtitleStreamId ?? selectedSubtitleStreamId ?? "off"}
                        loading={loadingSubtitleStreamId !== null}
                        disabled={inactive}
                        options={[
                          {
                            value: "off",
                            label: markDefault("Off", defaultTracks?.subtitle === null),
                          },
                          ...subtitleStreams.map((stream, index) => ({
                            value: stream.id,
                            label: markDefault(
                              subtitleLabels[index] ?? "",
                              defaultTracks?.subtitle === stream.id,
                            ),
                          })),
                        ]}
                        onValueChange={(value) => selectSubtitle(value === "off" ? null : value)}
                      />
                    ) : null}
                    {trackWarning === null &&
                    audioStreams.length === 0 &&
                    subtitleStreams.length === 0 ? (
                      <p>This file has no alternate audio or subtitle tracks.</p>
                    ) : null}
                    {onResetTrack === undefined ||
                    (audioStreams.length > 0 && subtitleSelection) ? null : (
                      <>
                        {audioStreams.length === 0 ? (
                          <Button disabled={inactive} onClick={() => onResetTrack("audio")}>
                            Audio: Use my settings
                          </Button>
                        ) : null}
                        {!subtitleSelection ? (
                          <Button disabled={inactive} onClick={() => onResetTrack("subtitle")}>
                            Subtitles: Use my settings
                          </Button>
                        ) : null}
                      </>
                    )}
                    <Button
                      className="media-player-info-toggle"
                      variant="ghost"
                      aria-pressed={infoOpen}
                      onClick={toggleInfo}
                    >
                      <Activity aria-hidden="true" size={16} />
                      Playback info
                    </Button>
                    {trackActionError == null ? null : <p role="alert">{trackActionError}</p>}
                    {trackMemoryError == null ? null : (
                      <p role="alert">
                        {trackMemoryError}
                        <Button onClick={onRetryTrackMemory}>Retry saving choice</Button>
                      </p>
                    )}
                    {audioOutputError === null ? null : <p role="alert">{audioOutputError}</p>}
                  </div>
                ) : null}
              </div>
              {onFullscreen === undefined ? null : (
                <Button
                  variant="icon"
                  onClick={onFullscreen}
                  aria-label={fullscreen ? "Exit fullscreen" : "Enter fullscreen"}
                >
                  {fullscreen ? (
                    <Minimize aria-hidden="true" size={19} />
                  ) : (
                    <Maximize aria-hidden="true" size={19} />
                  )}
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
