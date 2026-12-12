import { spawn } from "node:child_process";
import { lstat, mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { mediaRevision } from "@lumen/contracts";
import { notFound } from "../core/Errors";
import { type Transcoder, unavailable } from "./Transcoder";

export type SubtitleFormat = "vtt" | "srt" | "ass";

const EXTRACT_TIMEOUT_MS = 120_000;

const codecs: Record<SubtitleFormat, ReadonlyArray<string>> = {
  vtt: ["-c:s", "webvtt", "-f", "webvtt"],
  srt: ["-c:s", "srt", "-f", "srt"],
  ass: ["-c:s", "ass", "-f", "ass"],
};

export const subtitleMimeTypes: Record<SubtitleFormat, string> = {
  vtt: "text/vtt; charset=utf-8",
  srt: "application/x-subrip; charset=utf-8",
  ass: "text/x-ssa; charset=utf-8",
};

export interface SubtitleExtraction {
  readonly absolutePath: string;
  readonly trackId: string;
  readonly size: number;
  readonly modifiedAtMs: number;
  readonly signal: AbortSignal;
  readonly index: number;
  readonly format: SubtitleFormat;
  readonly sessionId: string;
  readonly userId: string;
}

interface Extraction {
  readonly controller: AbortController;
  readonly result: Promise<string>;
  readonly readers: Set<SubtitleExtraction>;
}

const checkFile = async (request: SubtitleExtraction) => {
  const details = await lstat(request.absolutePath).catch(() => null);
  if (
    !details?.isFile() ||
    mediaRevision(details.size, details.mtimeMs) !==
      mediaRevision(request.size, request.modifiedAtMs)
  )
    throw notFound("Subtitle source is unavailable");
};

/**
 * Copies one embedded text subtitle out of a file with FFmpeg, into the data directory and never
 * beside the media. Each run takes a transcoding slot, and identical requests share one run.
 */
export class SubtitleExtractor {
  private readonly running = new Map<string, Extraction>();

  constructor(
    private readonly root: string,
    private readonly transcoder: Transcoder,
  ) {}

  stopAll(): void {
    for (const job of this.running.values()) job.controller.abort();
  }

  stop(sessionId: string, userId: string): void {
    for (const job of this.running.values()) {
      for (const reader of job.readers)
        if (reader.sessionId === sessionId && reader.userId === userId) job.readers.delete(reader);
      if (job.readers.size === 0) job.controller.abort();
    }
  }

  async extract(request: SubtitleExtraction): Promise<string> {
    const { trackId, size, modifiedAtMs, index, format, signal } = request;
    const name = `${trackId}-${size.toString(16)}-${Math.trunc(modifiedAtMs).toString(16)}`;
    const path = join(this.root, `${name}-${index}.${format}`);
    signal.throwIfAborted();
    let job = this.running.get(path);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const result = this.run(request, path, controller.signal).finally(() => {
        if (this.running.get(path)?.controller === controller) this.running.delete(path);
      });
      job = { controller, result, readers: new Set() };
      this.running.set(path, job);
    }
    job.readers.add(request);
    const cancel = () => {
      job.readers.delete(request);
      if (job.readers.size === 0) job.controller.abort();
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const file = await job.result;
      if (!job.readers.has(request)) throw unavailable("Subtitle request was cancelled");
      return file;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  private async run(
    request: SubtitleExtraction,
    path: string,
    signal: AbortSignal,
  ): Promise<string> {
    await checkFile(request);
    if (
      await stat(path).then(
        (details) => details.isFile(),
        () => false,
      )
    )
      return path;
    await mkdir(this.root, { recursive: true });
    const sessionId = `subtitle-${crypto.randomUUID()}`;
    const { config } = await this.transcoder.admit(sessionId, "copy");
    signal.throwIfAborted();
    const partial = `${path}.${crypto.randomUUID()}.partial`;
    const child = spawn(
      config.ffmpeg,
      [
        ...["-hide_banner", "-loglevel", "error", "-nostdin", "-threads", String(config.threads)],
        ...["-i", request.absolutePath],
        ...["-map", `0:${request.index}`, ...codecs[request.format], partial],
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    child.stderr.resume();
    let finish = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const stop = () => child.kill("SIGKILL");
    this.transcoder.track({ sessionId, userId: request.userId, gpu: null, stop, finished });
    signal.addEventListener("abort", stop, { once: true });
    const timeout = setTimeout(stop, EXTRACT_TIMEOUT_MS);
    try {
      const code = await new Promise<number | null>((resolve) => {
        child.once("error", () => resolve(-1));
        child.once("close", resolve);
      });
      if (code !== 0) throw unavailable("FFmpeg could not extract this subtitle");
      await checkFile(request);
      signal.throwIfAborted();
      await rename(partial, path);
      return path;
    } finally {
      signal.removeEventListener("abort", stop);
      clearTimeout(timeout);
      finish();
      await rm(partial, { force: true });
    }
  }
}
