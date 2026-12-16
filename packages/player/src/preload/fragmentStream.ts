import { PLAYBACK_AHEAD_SECONDS } from "../shared/playback";

const BACK_BUFFER_SECONDS = 15;
const BACK_BUFFER_EVICT_STEP = 5;
const MIN_MSE_AHEAD_SECONDS = 15;
const MAX_MSE_BUFFER_BYTES = 48 * 1024 * 1024;

export interface FragmentController {
  readonly stop: () => void;
  readonly reattach: (url: string, onBuffered: () => void) => void;
}

// Chromium stops reading a non-seekable MP4 after only a couple of seconds. Feed
// fragmented MP4 into MediaSource so a pause can build a real playback buffer and
// unbuffered seeks can swap streams without recreating the video element.
export function attachFragments(
  video: HTMLVideoElement,
  url: string,
  type: string,
  fail: (kind: "network" | "decode") => void,
  onBuffered: () => void,
): FragmentController {
  const source = new MediaSource();
  const objectUrl = URL.createObjectURL(source);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let fetchAbort: AbortController | null = null;
  let streamGen = 0;
  let buffer: SourceBuffer | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | null = null;
  let pending: Uint8Array<ArrayBuffer> | undefined;
  let appendedBytes = 0;
  let waiting = false;
  let eof = false;
  let bufferedCallback = onBuffered;

  const abortFetch = () => {
    fetchAbort?.abort();
    fetchAbort = null;
    reader = null;
    pending = undefined;
    appendedBytes = 0;
    waiting = false;
    eof = false;
  };

  const stop = () => {
    streamGen++;
    abortFetch();
    lifetime.abort();
    URL.revokeObjectURL(objectUrl);
  };

  const error = (gen: number, kind: "network" | "decode") => {
    if (signal.aborted || gen !== streamGen) return;
    stop();
    fail(kind);
  };

  const waitUpdateEnd = (sb: SourceBuffer, gen: number): Promise<boolean> => {
    if (!sb.updating) return Promise.resolve(!signal.aborted && gen === streamGen);
    return new Promise((resolve) => {
      const done = () => {
        sb.removeEventListener("updateend", onEnd);
        signal.removeEventListener("abort", onAbort);
        resolve(!signal.aborted && gen === streamGen);
      };
      const onEnd = () => done();
      const onAbort = () => done();
      sb.addEventListener("updateend", onEnd, { once: true });
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  const evictBackBuffer = (sb: SourceBuffer, minKeepSeconds = BACK_BUFFER_SECONDS): boolean => {
    if (source.readyState !== "open" || eof || video.seeking || sb.updating) return false;
    const ranges = sb.buffered;
    if (!ranges.length) return false;
    const removeEnd = video.currentTime - minKeepSeconds;
    const threshold = minKeepSeconds === BACK_BUFFER_SECONDS ? BACK_BUFFER_EVICT_STEP : 0;
    if (removeEnd <= 0 || ranges.start(0) >= removeEnd - threshold) return false;
    try {
      sb.remove(0, removeEnd);
      return true;
    } catch {
      return false;
    }
  };

  const pump = async (gen: number) => {
    if (signal.aborted || gen !== streamGen || !buffer || !reader || buffer.updating) return;
    if (evictBackBuffer(buffer)) return;
    const ranges = buffer.buffered;
    const start = ranges.length ? ranges.start(0) : 0;
    const end = ranges.length ? ranges.end(ranges.length - 1) : 0;
    const ahead = end - video.currentTime;
    const estimatedBufferedBytes = end > 0 ? ((end - start) * appendedBytes) / end : 0;
    if (
      ahead >= PLAYBACK_AHEAD_SECONDS ||
      (ahead >= MIN_MSE_AHEAD_SECONDS && estimatedBufferedBytes >= MAX_MSE_BUFFER_BYTES)
    ) {
      waiting = true;
      return;
    }
    if (!pending) {
      const { done, value } = await reader.read();
      if (signal.aborted || gen !== streamGen) return;
      if (done) {
        eof = true;
        if (source.readyState === "open" && !buffer.updating) source.endOfStream();
        return;
      }
      pending = value;
    }
    if (signal.aborted || gen !== streamGen || buffer.updating) return;
    try {
      // Append the initial fragment in one call; once buffered, pace at about a second per step.
      const limit = end > 0 ? Math.max(4096, Math.ceil(appendedBytes / end)) : 1024 * 1024;
      const chunk = pending.subarray(0, limit);
      buffer.appendBuffer(chunk);
      appendedBytes += chunk.length;
      pending = chunk.length < pending.length ? pending.subarray(chunk.length) : undefined;
    } catch (cause) {
      // A high bitrate can fill Chromium's byte quota before the time limit.
      if (cause instanceof DOMException && cause.name === "QuotaExceededError") {
        if (evictBackBuffer(buffer, 2)) return;
        if (ahead > 1) waiting = true;
        else error(gen, "decode");
      } else error(gen, "decode");
    }
  };

  const next = (gen: number) => void pump(gen).catch(() => error(gen, "network"));

  const beginFetch = async (targetUrl: string, resetBuffer: boolean) => {
    const gen = ++streamGen;
    abortFetch();
    const controller = new AbortController();
    fetchAbort = controller;
    const fetching = fetch(targetUrl, { signal: controller.signal });
    try {
      if (resetBuffer && buffer) {
        if (buffer.updating) {
          if (source.readyState === "open") buffer.abort();
          if (!(await waitUpdateEnd(buffer, gen))) return;
        }
        if (buffer.buffered.length > 0) {
          buffer.remove(0, Infinity);
          if (!(await waitUpdateEnd(buffer, gen))) return;
        }
        if (source.readyState === "open") buffer.abort();
      }
      const response = await fetching;
      if (signal.aborted || gen !== streamGen) {
        void response.body?.cancel().catch(() => undefined);
        return;
      }
      if (!response.ok || !response.body) return error(gen, "network");
      reader = response.body.getReader();
      next(gen);
    } catch {
      error(gen, "network");
    }
  };

  const start = () => {
    const sb = source.addSourceBuffer(type);
    buffer = sb;
    const resume = () => {
      if (!waiting) {
        if (buffer) evictBackBuffer(buffer);
        return;
      }
      waiting = false;
      next(streamGen);
    };
    // A seek near the buffered edge can need more data before the next timeupdate.
    video.addEventListener("seeking", resume, { signal });
    video.addEventListener("timeupdate", resume, { signal });
    sb.addEventListener("error", () => error(streamGen, "decode"), { signal });
    sb.addEventListener(
      "updateend",
      () => {
        if (signal.aborted) return;
        bufferedCallback();
        next(streamGen);
      },
      { signal },
    );
    void beginFetch(url, false);
  };

  source.addEventListener(
    "sourceopen",
    () => {
      try {
        start();
      } catch {
        error(streamGen, "decode");
      }
    },
    { once: true, signal },
  );
  video.src = objectUrl;

  return {
    stop,
    reattach: (nextUrl, nextOnBuffered) => {
      if (signal.aborted) return;
      bufferedCallback = nextOnBuffered;
      if (!buffer) return error(streamGen, "decode");
      void beginFetch(nextUrl, true);
    },
  };
}
