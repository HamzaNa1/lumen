import type { CatalogItem, MusicTrack, PlayerState } from "@lumen/contracts";
import type { PlaybackRuntime } from "../runtime.ts";

export type Song = CatalogItem &
  Partial<Pick<MusicTrack, "album" | "albumId" | "artist" | "artistId" | "available">>;
interface Entry {
  readonly key: number;
  readonly song: Song;
}
export interface MusicQueueState {
  readonly entries: readonly Entry[];
  readonly current: Entry;
  readonly shuffle: boolean;
  readonly repeat: "off" | "all" | "one";
  readonly player: PlayerState | null;
  readonly error: string | null;
}

function shuffled(entries: readonly Entry[]) {
  const result = [...entries];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = result[i],
      b = result[j];
    if (a && b) {
      result[i] = b;
      result[j] = a;
    }
  }
  return result;
}

export function adjacentSong(queue: MusicQueueState, direction: 1 | -1) {
  const index = queue.entries.indexOf(queue.current) + direction;
  return (
    queue.entries[index] ??
    (queue.repeat === "all" ? queue.entries.at(direction === 1 ? 0 : -1) : undefined)
  );
}

export class MusicQueue {
  private serial = 0;
  private generation = 0;
  private queue: MusicQueueState | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly playback: PlaybackRuntime,
    private readonly connectionId: string,
    private readonly refresh: () => void,
  ) {}

  snapshot = () => this.queue;
  current = () => this.queue?.current.song.id;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(queue: MusicQueueState | null) {
    this.queue = queue;
    for (const listener of this.listeners) listener();
  }

  private entries(songs: readonly Song[]) {
    return songs
      .filter((song) => song.kind === "track" && song.available !== false)
      .map((song) => ({ key: ++this.serial, song }));
  }

  play(songs: readonly Song[], from?: Song, shuffle = false) {
    const ordered = this.entries(songs);
    const entries = shuffle ? shuffled(ordered) : ordered;
    const current = from ? entries.find((entry) => entry.song.id === from.id) : entries[0];
    if (current)
      this.start(
        { entries, current, shuffle, repeat: "off", player: null, error: null },
        from?.resumePositionSeconds ?? 0,
      );
  }

  add(songs: readonly Song[]) {
    if (!this.queue) return this.play(songs);
    this.publish({ ...this.queue, entries: [...this.queue.entries, ...this.entries(songs)] });
  }

  remove(entry: Entry) {
    const q = this.queue;
    if (!q || entry === q.current) return;
    this.publish({ ...q, entries: q.entries.filter((item) => item !== entry) });
  }

  toggleShuffle() {
    const q = this.queue;
    if (!q) return;
    const entries = q.shuffle
      ? [...q.entries].sort((a, b) => a.key - b.key)
      : [q.current, ...shuffled(q.entries.filter((entry) => entry !== q.current))];
    this.publish({ ...q, shuffle: !q.shuffle, entries });
  }

  cycleRepeat() {
    const q = this.queue;
    if (q)
      this.publish({
        ...q,
        repeat: q.repeat === "off" ? "all" : q.repeat === "all" ? "one" : "off",
      });
  }

  select(entry: Entry) {
    const q = this.queue;
    if (q?.entries.includes(entry)) this.start({ ...q, current: entry });
  }

  private start(queue: MusicQueueState, startAtSeconds = 0) {
    const generation = ++this.generation;
    const previous = this.queue;
    this.publish({ ...queue, player: null, error: null });
    void this.playback
      .startMusic({
        connectionId: this.connectionId,
        itemId: queue.current.song.id,
        startAtSeconds,
      })
      .then(() => this.playback.state())
      .then((state) => {
        if (generation !== this.generation) return;
        if (!state || state.itemId !== queue.current.song.id) throw new Error("Track unavailable");
        if (previous) this.refresh();
        this.receive(state);
      })
      .catch((cause) => {
        if (generation === this.generation) this.fail(cause);
      });
  }

  private receive(player: PlayerState) {
    const q = this.queue;
    if (!q || player.itemId !== q.current.song.id) return;
    if (!player.ended) return this.publish({ ...q, player });
    const next = q.repeat === "one" ? q.current : adjacentSong(q, 1);
    if (next) this.select(next);
    else this.stop();
  }

  onState(player: PlayerState | null) {
    // The start promise supplies the first snapshot. Ignore late events from a replaced session, even on repeat.
    if (this.queue?.player && player) this.receive(player);
  }

  fail(cause: unknown) {
    if (!this.queue) return;
    ++this.generation;
    this.publish({
      ...this.queue,
      player: null,
      error: cause instanceof Error ? cause.message : String(cause),
    });
    void this.playback.stopMusic().catch(() => undefined);
  }

  stop() {
    if (!this.queue) return;
    ++this.generation;
    this.publish(null);
    void this.playback
      .stopMusic()
      .catch(() => undefined)
      .then(this.refresh);
  }
}
