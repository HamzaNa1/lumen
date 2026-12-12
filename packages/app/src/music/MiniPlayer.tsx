import { adjacentSong, type MusicQueueState } from "@lumen/client/runtime";
import { Button, Popover, PopoverTitle } from "@lumen/ui";
import { Link } from "@tanstack/react-router";
import {
  ListMusic,
  Pause,
  Play,
  Repeat,
  Repeat1,
  RotateCcw,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { memo, useRef, useState, useSyncExternalStore } from "react";
import { errorMessage, formatClock } from "../format";
import { useRuntime } from "../Runtime";
import { itemPage, useWorkspace } from "../Workspace";
import { Cover } from "./Cover";

export function MiniPlayer() {
  const { music, offline } = useWorkspace();
  const { playback } = useRuntime();
  const queue = useSyncExternalStore(music.subscribe, music.snapshot);
  const drag = useRef<string | null>(null);
  const [seek, setSeek] = useState<{ sessionId: string; position: number } | null>(null);
  if (!queue) return null;
  const { player, current, entries, repeat, shuffle, error } = queue;
  const { song } = current;
  const previous = adjacentSong(queue, -1),
    next = adjacentSong(queue, 1);
  const paused = player?.paused || player?.awaitingInteraction;
  const position =
    seek && seek.sessionId === player?.sessionId ? seek.position : (player?.positionSeconds ?? 0);
  const duration = player?.durationSeconds ?? (song.durationMs ?? 0) / 1000;
  const RepeatIcon = repeat === "one" ? Repeat1 : Repeat;
  const control = (command: Promise<unknown>) =>
    void command.catch((cause) => {
      if (player && music.snapshot()?.player?.sessionId === player.sessionId) music.fail(cause);
    });
  const toggle = () => {
    if (error) music.select(current);
    else if (player)
      control(
        player.awaitingInteraction
          ? playback.allowPlayback()
          : playback.pause(player.sessionId, !player.paused),
      );
  };
  return (
    <section className="music-player" aria-label="Music player">
      <div className="music-now">
        <Cover title={song.album ?? song.title} artworkId={song.artworkId} />
        <div>
          {song.albumId && !offline ? (
            <Link
              to="/library/$libraryId/album/$albumId"
              params={{ libraryId: song.libraryId, albumId: song.albumId }}
            >
              {song.title}
            </Link>
          ) : !offline ? (
            <Link {...itemPage(song)}>{song.title}</Link>
          ) : (
            <strong>{song.title}</strong>
          )}
          {error ? (
            <span className="music-error" role="alert" title={error}>
              {errorMessage(new Error(error), "Playback failed")}
            </span>
          ) : (
            <span>
              {player?.awaitingInteraction
                ? "Press play to listen"
                : (song.artist ?? song.album ?? "Music")}
            </span>
          )}
        </div>
      </div>
      <div className="music-transport">
        <div className="music-controls">
          <Button
            variant="icon"
            aria-label="Shuffle queue"
            aria-pressed={shuffle}
            onClick={() => music.toggleShuffle()}
          >
            <Shuffle size={16} />
          </Button>
          <Button
            variant="icon"
            aria-label="Previous track"
            disabled={!previous}
            onClick={() => previous && music.select(previous)}
          >
            <SkipBack size={17} fill="currentColor" />
          </Button>
          <Button
            variant="primary"
            className="music-toggle"
            aria-label={
              error
                ? "Retry track"
                : paused
                  ? "Play track"
                  : player
                    ? "Pause track"
                    : "Starting track"
            }
            disabled={!player && !error}
            onClick={toggle}
          >
            {error ? (
              <RotateCcw size={17} />
            ) : paused || !player ? (
              <Play size={16} fill="currentColor" />
            ) : (
              <Pause size={16} fill="currentColor" />
            )}
          </Button>
          <Button
            variant="icon"
            aria-label="Next track"
            disabled={!next}
            onClick={() => next && music.select(next)}
          >
            <SkipForward size={17} fill="currentColor" />
          </Button>
          <Button
            variant="icon"
            aria-label={`Repeat ${repeat}`}
            aria-pressed={repeat !== "off"}
            onClick={() => music.cycleRepeat()}
          >
            <RepeatIcon size={16} />
          </Button>
        </div>
        <div className="music-time">
          <span>{formatClock(position)}</span>
          <input
            aria-label="Seek track"
            type="range"
            min={0}
            max={duration}
            step={0.1}
            value={position}
            disabled={!player || !duration}
            onChange={(event) => {
              const target = event.currentTarget.valueAsNumber;
              if (player && drag.current === player.sessionId)
                setSeek({ sessionId: player.sessionId, position: target });
              else if (player) control(playback.seek(player.sessionId, target));
            }}
            onPointerDown={(event) => {
              drag.current = player?.sessionId ?? null;
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerUp={(event) => {
              setSeek(null);
              if (player && drag.current === player.sessionId)
                control(playback.seek(player.sessionId, event.currentTarget.valueAsNumber));
              drag.current = null;
            }}
            onPointerCancel={() => {
              drag.current = null;
              setSeek(null);
            }}
          />
          <span>{formatClock(duration)}</span>
        </div>
      </div>
      <div className="music-tools">
        <div className="music-volume">
          <Button
            variant="icon"
            disabled={!player}
            aria-label={player?.muted ? "Unmute music" : "Mute music"}
            onClick={() =>
              player && control(playback.volume(player.sessionId, player.volume, !player.muted))
            }
          >
            {player?.muted ? <VolumeX size={17} /> : <Volume2 size={17} />}
          </Button>
          <input
            type="range"
            aria-label="Music volume"
            min={0}
            max={100}
            disabled={!player}
            value={player?.muted ? 0 : (player?.volume ?? 100)}
            onChange={(event) =>
              player &&
              control(playback.volume(player.sessionId, event.currentTarget.valueAsNumber, false))
            }
          />
        </div>
        <QueuePopover
          entries={entries}
          current={current}
          status={error ? "Unavailable" : !player ? "Starting" : paused ? "Paused" : "Now playing"}
        />
        <Button
          variant="icon"
          aria-label="Stop music"
          title="Stop music and clear queue"
          onClick={() => music.stop()}
        >
          <X size={18} />
        </Button>
      </div>
    </section>
  );
}

const QueuePopover = memo(function QueuePopover({
  entries,
  current,
  status,
}: Pick<MusicQueueState, "entries" | "current"> & { status: string }) {
  const { music } = useWorkspace();
  const [open, setOpen] = useState(false);
  return (
    <Popover
      side="top"
      className="music-queue"
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button variant="ghost" aria-label="Playback queue">
          <ListMusic size={18} />
          {entries.length}
        </Button>
      }
    >
      <div className="queue-heading">
        <PopoverTitle>Playback queue</PopoverTitle>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setOpen(false);
            music.stop();
          }}
        >
          Stop and clear
        </Button>
      </div>
      <div className="queue-list">
        {entries.map((entry) => (
          <div key={entry.key} className="queue-entry" aria-current={entry === current}>
            <button
              type="button"
              aria-label={`Play ${entry.song.title}`}
              onClick={() => music.select(entry)}
            >
              <Cover
                title={entry.song.album ?? entry.song.title}
                artworkId={entry.song.artworkId}
              />
              <span className="queue-title">{entry.song.title}</span>
            </button>
            {entry === current ? (
              <span className="queue-status">{status}</span>
            ) : (
              <Button
                variant="icon"
                aria-label={`Remove ${entry.song.title}`}
                onClick={() => music.remove(entry)}
              >
                <X size={15} />
              </Button>
            )}
          </div>
        ))}
      </div>
    </Popover>
  );
});
