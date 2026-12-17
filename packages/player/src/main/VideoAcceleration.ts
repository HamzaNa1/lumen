import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Schema } from "effect";

// Chromium can report video decoding enabled on the software-only Microsoft adapter.
export const onlyBasicRenderDriver = Schema.is(
  Schema.Struct({
    gpuDevice: Schema.NonEmptyArray(
      Schema.Struct({ vendorId: Schema.Literal(0x1414), deviceId: Schema.Literal(0x8c) }),
    ),
  }),
);

type Encoder = "h264_videotoolbox" | "h264_nvenc" | "h264_qsv" | "h264_amf";
export interface Acceleration {
  decoder: "videotoolbox" | "d3d11va" | null;
  encoder: Encoder | null;
}

type Video = {
  index: number;
  codec_name: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
};

const run = promisify(execFile);
const hardwareOptions = (encoder: Encoder, bitrate: number) => [
  "-c:v",
  encoder,
  "-bf",
  "0",
  ...(encoder === "h264_videotoolbox" ? ["-allow_sw", "0", "-realtime", "1"] : []),
  ...(encoder === "h264_videotoolbox" && process.arch === "arm64"
    ? ["-q:v", "70"]
    : ["-b:v", String(bitrate)]),
];

// A Windows build can advertise all three encoders on a machine without a usable GPU.
let cached: { ffmpeg: string; encoder: Encoder | null } | undefined;
async function windowsEncoder(ffmpeg: string, signal: AbortSignal) {
  if (cached?.ffmpeg === ffmpeg) return cached.encoder;
  for (const encoder of ["h264_nvenc", "h264_qsv", "h264_amf"] as const) {
    try {
      const { stdout } = await run(
        ffmpeg,
        [
          ...["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=s=640x360"],
          ...["-frames:v", "1", ...hardwareOptions(encoder, 2000000)],
          ...["-pix_fmt", "nv12", "-f", "h264", "pipe:1"],
        ],
        { signal, windowsHide: true, timeout: 2000, killSignal: "SIGKILL", encoding: "buffer" },
      );
      if (!stdout.length) continue;
      cached = { ffmpeg, encoder };
      return encoder;
    } catch {
      signal.throwIfAborted();
    }
  }
  cached = { ffmpeg, encoder: null };
  return null;
}

export async function videoAcceleration(
  ffmpeg: string,
  video: Video,
  signal: AbortSignal,
): Promise<Acceleration | null> {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "win32") return null;
  const encoder = mac ? "h264_videotoolbox" : await windowsEncoder(ffmpeg, signal);
  const supported =
    (video.codec_name === "h264" && video.pix_fmt === "yuv420p") ||
    (["hevc", "av1", "vp9"].includes(video.codec_name) &&
      (video.pix_fmt === "yuv420p" || video.pix_fmt === "yuv420p10le"));
  const decoder = supported ? (mac ? "videotoolbox" : "d3d11va") : null;
  return encoder || decoder ? { encoder, decoder } : null;
}

export function videoOptions(
  video: Video,
  acceleration: Acceleration | null,
  frameRate: number | null,
  filters: string[],
) {
  const { decoder, encoder } = acceleration ?? {};
  const input: string[] = [];
  const surface = decoder === "videotoolbox" ? "videotoolbox_vld" : "d3d11";
  const scale = !filters.length;
  const shared =
    decoder === "videotoolbox" &&
    video.pix_fmt === "yuv420p" &&
    scale &&
    video.width &&
    !(video.width % 2) &&
    video.height &&
    !(video.height % 2);
  if (decoder) {
    // Require hardware frames so a silent decoder downgrade cannot masquerade as acceleration.
    input.push(
      "-xerror",
      `-hwaccel:${video.index}`,
      decoder,
      `-hwaccel_output_format:${video.index}`,
      surface,
    );
    if (video.codec_name === "av1") input.push(`-c:${video.index}`, "av1");
    if (!shared)
      filters.unshift(
        "hwdownload",
        video.pix_fmt === "yuv420p10le" ? "format=p010le" : "format=nv12",
      );
  }
  if (scale && !shared) filters.push("scale=ceil(iw/2)*2:ceil(ih/2)*2");
  const bitrate = Math.round(
    (video.width ?? 1920) * (video.height ?? 1080) * (frameRate ?? 30) * 0.25,
  );
  const output = encoder
    ? [
        ...hardwareOptions(encoder, Math.min(80000000, Math.max(2000000, bitrate))),
        "-pix_fmt",
        shared ? `+${surface}` : "nv12",
      ]
    : [
        "-c:v",
        "libx264",
        "-threads",
        "4",
        "-preset",
        "veryfast",
        "-tune",
        "zerolatency",
        "-pix_fmt",
        "yuv420p",
      ];
  return { input, output };
}
