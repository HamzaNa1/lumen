import { PLAYBACK_AHEAD_SECONDS } from "../shared/playback";

// Chromium stops reading a non-seekable MP4 after only a couple of seconds. Feed
// FFmpeg's fragments into MediaSource so a pause can build a real playback buffer.
export function attachFragments(
  video: HTMLVideoElement,
  url: string,
  type: string,
  fail: (kind: "network" | "decode") => void,
  onBuffered: () => void,
) {
  const source = new MediaSource();
  const objectUrl = URL.createObjectURL(source);
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => {
    controller.abort();
    URL.revokeObjectURL(objectUrl);
  };
  const error = (kind: "network" | "decode") => {
    if (signal.aborted) return;
    stop();
    fail(kind);
  };
  const start = async () => {
    const buffer = source.addSourceBuffer(type);
    const response = await fetch(url, { signal });
    if (!response.ok || !response.body) return error("network");
    const reader = response.body.getReader();
    let pending: Uint8Array<ArrayBuffer> | undefined;
    let appendedBytes = 0;
    let waiting = false;
    const pump = async () => {
      if (signal.aborted) return;
      const ranges = buffer.buffered;
      const end = ranges.length ? ranges.end(ranges.length - 1) : 0;
      const ahead = end - video.currentTime;
      if (ahead >= PLAYBACK_AHEAD_SECONDS) {
        waiting = true;
        return;
      }
      if (!pending) {
        const { done, value } = await reader.read();
        if (signal.aborted) return;
        if (done) return source.endOfStream();
        pending = value;
      }
      try {
        // Fetch can coalesce a long stretch while paused. Append about a second at a time.
        const limit = end > 0 ? Math.max(4096, appendedBytes / end) : 64 * 1024;
        const chunk = pending.subarray(0, limit);
        buffer.appendBuffer(chunk);
        appendedBytes += chunk.length;
        pending = chunk.length < pending.length ? pending.subarray(chunk.length) : undefined;
      } catch (cause) {
        // A high bitrate can fill Chromium's byte quota before the time limit.
        if (cause instanceof DOMException && cause.name === "QuotaExceededError" && ahead > 1)
          waiting = true;
        else error("decode");
      }
    };
    const next = () => void pump().catch(() => error("network"));
    const resume = () => {
      if (!waiting) return;
      waiting = false;
      next();
    };
    // A seek near the buffered edge can need more data before the next timeupdate.
    video.addEventListener("seeking", resume, { signal });
    video.addEventListener("timeupdate", resume, { signal });
    buffer.addEventListener("error", () => error("decode"), { signal });
    buffer.addEventListener("updateend", onBuffered, { signal });
    buffer.addEventListener("updateend", next, { signal });
    next();
  };
  source.addEventListener("sourceopen", () => void start().catch(() => error("decode")), {
    once: true,
    signal,
  });
  video.src = objectUrl;
  return stop;
}
