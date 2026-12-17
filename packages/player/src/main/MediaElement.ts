import { PlaybackUnavailableError } from "@lumen/client";
import type { MediaCommand, MediaReply, MediaSample } from "@lumen/contracts";
import { BrowserWindow, type IpcMainEvent, ipcMain, screen, type WebContents } from "electron";
import type { SubtitleCue } from "../shared/playback";
import { videoDecoder } from "./VideoDecoder";

export class MediaOutsideBuffer extends Error {}
export class MediaDecodeFailure extends Error {}
export class MediaLoadCancelled extends Error {}

const failure = (error: MediaReply["error"]) => {
  if (error === "unbuffered") return new MediaOutsideBuffer();
  if (error === "decode") return new MediaDecodeFailure("Could not decode the media");
  if (error === "cancelled") return new MediaLoadCancelled("Playback request was cancelled");
  if (error === "unloaded") return new PlaybackUnavailableError();
  return new Error("The connection was lost while playing this file");
};

/** One generation per source, including seeks that restart a conversion. */
export class MediaElement {
  private generation = 0;
  private sequence = 0;
  private decoderInfo: ReturnType<typeof videoDecoder> | null = null;
  private readonly supportCache = new Map<string, boolean>();
  private pending = new Map<number, (result: MediaReply | Error) => void>();
  onFailure: ((error: Error) => void) | null = null;

  constructor(private readonly contents: WebContents) {
    const receive = (event: IpcMainEvent, reply: MediaReply) => {
      if (event.sender !== contents || reply.generation !== this.generation) return;
      if (reply.id === 0) this.onFailure?.(failure(reply.error));
      else this.pending.get(reply.id)?.(reply.error ? failure(reply.error) : reply);
    };
    ipcMain.on("media:reply", receive);
    contents.once("destroyed", () => {
      ipcMain.off("media:reply", receive);
      this.supportCache.clear();
      this.stop();
    });
    contents.on("render-process-gone", () => {
      this.supportCache.clear();
      this.onFailure?.(new Error("The player closed unexpectedly"));
    });
  }

  async info() {
    const generation = this.generation;
    const sample = await this.request({ kind: "info" });
    if (!sample.width) return { sample, decoding: null };
    this.decoderInfo ??= videoDecoder(this.contents).catch(() => null);
    const decoding = await this.decoderInfo;
    if (generation !== this.generation) throw failure("cancelled");
    // Chromium can publish the decoder name after the first frame.
    if (!decoding) this.decoderInfo = null;
    return { sample, decoding };
  }

  get display() {
    const window = BrowserWindow.fromWebContents(this.contents);
    const display = window
      ? screen.getDisplayMatching(window.getBounds())
      : screen.getPrimaryDisplay();
    return {
      refreshRate: display.displayFrequency > 0 ? display.displayFrequency : null,
      width: Math.round(display.size.width * display.scaleFactor),
      height: Math.round(display.size.height * display.scaleFactor),
    };
  }

  stop() {
    if (!this.contents.isDestroyed()) this.send(0, { kind: "stop" });
    this.generation++;
    this.decoderInfo = null;
    for (const complete of this.pending.values()) complete(failure("cancelled"));
  }

  private send(id: number, command: MediaCommand) {
    this.contents.send("media:command", this.generation, id, command);
  }

  cue(cue: SubtitleCue | null) {
    if (!this.contents.isDestroyed()) this.send(0, cue ?? { kind: "clearSubtitles" });
  }

  async supports(type: string, fragmented: boolean) {
    const key = `${fragmented ? "1" : "0"}:${type}`;
    const cached = this.supportCache.get(key);
    if (cached !== undefined) return cached;
    const reply = await this.exchange({ kind: "supports", type, fragmented });
    const supported = reply.supported === true;
    this.supportCache.set(key, supported);
    return supported;
  }

  async request(command: MediaCommand, timeout?: number): Promise<MediaSample> {
    const reply = await this.exchange(command, timeout);
    if (!reply.sample) throw failure(reply.error);
    return reply.sample;
  }

  private exchange(
    command: MediaCommand,
    // Either stream attachment can wait on a new server conversion's first frame.
    timeout = command.kind === "load" || command.kind === "reattach" ? 30000 : 3000,
  ): Promise<MediaReply> {
    if (this.contents.isDestroyed()) return Promise.reject(failure("unloaded"));
    if (this.pending.size >= 64) return Promise.reject(new Error("Player is busy"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const finish = (result: MediaReply | Error) => {
        this.pending.delete(id);
        clearTimeout(timer);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      const timer = setTimeout(() => finish(new Error("Player did not respond")), timeout);
      this.pending.set(id, finish);
      this.send(id, command);
    });
  }
}
