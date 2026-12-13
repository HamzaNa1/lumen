import { type PlayerSession, subtitleUrl } from "@lumen/contracts";

interface LoadedTrack {
  readonly id: string;
  readonly element: HTMLTrackElement;
  readonly cues: ReadonlyArray<{ cue: TextTrackCue; start: number; end: number }>;
}

const failed = "Couldn’t load this subtitle track. Try again or choose another track.";

const remove = (element: HTMLTrackElement) => {
  element.track.mode = "disabled";
  element.remove();
  URL.revokeObjectURL(element.src);
};

/** The browser parses and renders WebVTT. Only a restarted conversion changes its clock. */
export class BrowserSubtitles {
  private loaded: LoadedTrack | null = null;
  private pending: AbortController | null = null;
  private offset = 0;
  private visible = true;
  loadingId: string | null = null;
  error: string | null = null;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly origin: string,
    private readonly session: PlayerSession,
    private readonly update: () => void,
  ) {}

  get selectedId() {
    return this.loaded?.id ?? null;
  }

  cancel() {
    this.pending?.abort();
    this.pending = null;
    this.loadingId = null;
  }

  clear() {
    this.cancel();
    if (this.loaded) remove(this.loaded.element);
    this.loaded = null;
    this.error = null;
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    if (this.loaded) this.loaded.element.track.mode = visible ? "showing" : "hidden";
  }

  synchronize(offset: number) {
    // WebKit can also expose in-band tracks. Off and the selected WebVTT must win.
    for (const track of Array.from(this.video.textTracks))
      if (
        track !== this.loaded?.element.track &&
        track.mode === "showing" &&
        (track.kind === "subtitles" || track.kind === "captions")
      )
        track.mode = "disabled";
    if (this.loaded) {
      if (this.offset !== offset) this.retime(this.loaded, offset);
      this.setVisible(this.visible);
      this.refreshPausedCue();
    }
    this.offset = offset;
  }

  private refreshPausedCue() {
    // Chromium can leave activeCues empty on the first frame of a paused replacement source.
    if (
      this.video.paused &&
      this.video.currentTime === 0 &&
      this.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      !this.video.seeking
    )
      this.video.currentTime = 0;
  }

  private retime({ element, cues }: LoadedTrack, offset: number) {
    const { track } = element;
    track.mode = "hidden";
    for (const { cue, start, end } of cues) {
      if (cue.track === track) track.removeCue(cue);
      if (end <= offset) continue;
      cue.startTime = Math.max(0, start - offset);
      cue.endTime = end - offset;
      track.addCue(cue);
    }
  }

  async select(id: string | null) {
    this.cancel();
    this.error = null;
    if (id === null) {
      this.clear();
      this.update();
      return;
    }
    if (id === this.selectedId) return;
    const controller = new AbortController();
    this.pending = controller;
    const { signal } = controller;
    this.loadingId = id;
    this.update();
    const element = document.createElement("track");
    try {
      const response = await fetch(subtitleUrl(this.origin, this.session, id), { signal });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("text/vtt"))
        throw new Error(failed);
      const data = await response.blob();
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        element.onload = () => resolve();
        element.onerror = () => reject(new Error(failed));
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        element.kind = "subtitles";
        element.src = URL.createObjectURL(data);
        this.video.append(element);
        element.track.mode = "hidden";
      });
      signal.throwIfAborted();
      const cues = Array.from(element.track.cues ?? [], (cue) => {
        // Leave room for the player's timeline and transport controls.
        if (cue instanceof VTTCue && cue.line === "auto") cue.line = -4;
        return { cue, start: cue.startTime, end: cue.endTime };
      });
      if (!cues.length) throw new Error(failed);
      const loaded = { id, element, cues };
      if (this.offset > 0) this.retime(loaded, this.offset);
      element.track.mode = this.visible ? "showing" : "hidden";
      if (this.loaded) remove(this.loaded.element);
      this.loaded = loaded;
      this.refreshPausedCue();
    } catch (cause) {
      remove(element);
      if (signal.aborted) throw cause;
      this.error = failed;
      throw new Error(failed);
    } finally {
      if (this.pending === controller) {
        this.pending = null;
        this.loadingId = null;
        this.update();
      }
    }
  }
}
