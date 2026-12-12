// Chromium stops reading a non-seekable MP4 after only a couple of seconds. Feed
// FFmpeg's fragments into MediaSource so a pause can build a real playback buffer.
const AHEAD_SECONDS = 15;

export function attachFragments(
  video: HTMLVideoElement,
  url: string,
  type: string,
  fail: (kind: "network" | "decode") => void,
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
    const pump = async () => {
      if (signal.aborted) return;
      const ranges = buffer.buffered;
      const ahead = ranges.length ? ranges.end(ranges.length - 1) - video.currentTime : 0;
      if (ahead >= AHEAD_SECONDS) {
        video.addEventListener("timeupdate", next, { once: true, signal });
        return;
      }
      if (!pending) {
        const { done, value } = await reader.read();
        if (signal.aborted) return;
        if (done) return source.endOfStream();
        pending = value;
      }
      try {
        buffer.appendBuffer(pending);
        pending = undefined;
      } catch (cause) {
        // A high bitrate can fill Chromium's byte quota before the time limit.
        if (cause instanceof DOMException && cause.name === "QuotaExceededError" && ahead > 1)
          video.addEventListener("timeupdate", next, { once: true, signal });
        else error("decode");
      }
    };
    const next = () => void pump().catch(() => error("network"));
    buffer.addEventListener("error", () => error("decode"), { signal });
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
