export interface TranscodingPlan {
  readonly format: "mp4" | "webm";
  readonly audioIndex: number;
  readonly video: "copy" | "h264" | "vp8" | "none";
  readonly audio: "copy" | "aac" | "opus";
}

// Starting FFmpeg at EOF produces an empty stream. Leave a short decodable tail for End seeks.
export const conversionStart = (position: number, duration: number | null): number =>
  duration !== null && duration > 0 ? Math.min(position, Math.max(0, duration - 0.25)) : position;

export const setTranscodingParameters = (url: URL, plan: TranscodingPlan, start: number): void => {
  url.searchParams.set("transcode", "1");
  url.searchParams.set("format", plan.format);
  url.searchParams.set("video", plan.video);
  url.searchParams.set("audio", plan.audio);
  url.searchParams.set("audioIndex", String(plan.audioIndex));
  url.searchParams.set("start", String(start));
};
