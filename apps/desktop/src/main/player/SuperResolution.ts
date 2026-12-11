import type { Dimensions } from "@lumen/contracts";
import { Option, Schema } from "effect";

const NVIDIA = 0x10de;
/** Below this, the picture barely grows and the GPU would work for nothing. */
const MINIMUM_SCALE = 1.1;
/** Keeps a tiny video from asking the video processor for an outsized frame. */
const MAXIMUM_SCALE = 4;

const GpuInfo = Schema.Struct({
  gpuDevice: Schema.Array(
    Schema.Struct({
      active: Schema.Boolean,
      vendorId: Schema.Number,
      deviceString: Schema.optional(Schema.String),
    }),
  ),
  auxAttributes: Schema.optional(Schema.Struct({ glRenderer: Schema.optional(Schema.String) })),
});
const decodeGpuInfo = Schema.decodeUnknownOption(GpuInfo);

const VideoParams = Schema.Struct({
  dw: Schema.Number,
  dh: Schema.Number,
  gamma: Schema.optional(Schema.String),
});
const decodeVideoParams = Schema.decodeUnknownOption(VideoParams);

/**
 * Whether the GPU the app draws with, from Electron's complete GPU info, is an NVIDIA RTX card on
 * Windows. The video helper renders on the same adapter, since the app imports its textures.
 */
export const supportsSuperResolution = (platform: string, gpuInfo: unknown): boolean => {
  if (platform !== "win32") return false;
  const info = Option.getOrNull(decodeGpuInfo(gpuInfo));
  const active = info?.gpuDevice.find((device) => device.active);
  if (info === null || active?.vendorId !== NVIDIA) return false;
  return /\bRTX\b/i.test(`${active.deviceString ?? ""} ${info.auxAttributes?.glRenderer ?? ""}`);
};

/**
 * mpv's `vf` that upscales video with mpv's `video-params` to fill a display of `display` pixels,
 * and the size it upscales to; an empty filter where it would not grow the picture. HDR video is
 * left alone, since NVIDIA upscales SDR.
 */
export const superResolutionFilter = (
  videoParams: unknown,
  display: Dimensions,
): { readonly filter: string; readonly size: Dimensions | null } => {
  const video = Option.getOrNull(decodeVideoParams(videoParams));
  if (video === null || video.dw <= 0 || video.dh <= 0 || ["pq", "hlg"].includes(video.gamma ?? ""))
    return { filter: "", size: null };
  const fit = Math.min(display.width / video.dw, display.height / video.dh, MAXIMUM_SCALE);
  if (!(fit >= MINIMUM_SCALE)) return { filter: "", size: null };
  const scale = Math.floor(fit * 100) / 100;
  return {
    filter: `@lumen-super-resolution:d3d11vpp=scale=${scale}:scaling-mode=nvidia`,
    size: { width: Math.round(video.dw * scale), height: Math.round(video.dh * scale) },
  };
};
