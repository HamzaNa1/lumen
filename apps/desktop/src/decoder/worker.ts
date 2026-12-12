import { join } from "node:path";
import { createInterface } from "node:readline";
import type { MediaCommand } from "@lumen/contracts";
import { hdrToSdr, hdrTransfer } from "@lumen/contracts/video-color";

export interface DecodeRequest {
  url: string;
  position: number;
  audio: number | null;
  subtitle: number | null;
  stereo: boolean;
  force: boolean;
  directory: string | null;
  display?: { width: number; height: number };
}

type Stream = {
  index: number;
  codec_name: string;
  codec_type: string;
  channels?: number;
  width?: number;
  height?: number;
  pix_fmt?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  profile?: string;
  avg_frame_rate?: string;
  disposition: { attached_pic: number };
};

export interface SourceInfo {
  kind: "source";
  local: boolean;
  frameRate: number | null;
  pixelFormat: string | null;
  primaries: string | null;
  transfer: string | null;
}
export type DecoderMessage = SourceInfo | Extract<MediaCommand, { kind: "cue" }>;

// stdout carries only the fragmented MP4. Keep control messages out of the media stream.
const send = (message: DecoderMessage) => process.stderr.write(`${JSON.stringify(message)}\n`);
const seconds = (value: string) =>
  value
    .replace(",", ".")
    .split(":")
    .reduce((n, part) => n * 60 + Number(part), 0);

async function captions(stream: ReadableStream<Uint8Array>) {
  let block = "";
  const decoder = new TextDecoder();
  for await (const bytes of stream) {
    block += decoder.decode(bytes, { stream: true }).replaceAll("\r", "");
    if (block.length > 1024 * 1024) throw new Error("Subtitle cue too large");
    const parts = block.split("\n\n");
    block = parts.pop() ?? "";
    for (const cue of parts) {
      const [, times, ...lines] = cue.split("\n");
      const [from, to] = times?.split(" --> ") ?? [];
      if (!from || !to) continue;
      const start = seconds(from),
        end = seconds(to);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start)
        send({ kind: "cue", start, end, text: lines.join("\n") });
    }
  }
}

let child: Bun.Subprocess | undefined;
const stop = () => {
  child?.kill("SIGKILL");
  process.exit();
};
process.on("SIGTERM", stop);
const control = createInterface({ input: process.stdin });
control.once("close", stop);
control.once("line", (line) => {
  void play(JSON.parse(line)).then(
    (code) => process.exit(code),
    () => {
      child?.kill("SIGKILL");
      process.exit(1);
    },
  );
});

async function play(request: DecodeRequest) {
  const binary = (name: string) =>
    request.directory === null
      ? name
      : join(request.directory, process.platform === "win32" ? `${name}.exe` : name);
  // A library file cannot direct either tool to a playlist, local path or external resource.
  const input = [
    "-protocol_whitelist",
    "http,tcp",
    "-format_whitelist",
    "mov,matroska,webm,avi,mpeg,mpegts,asf,flv,ogg,mp3,flac,wav,aac,ac3,eac3,dts,aiff,ape,wv,opus,amr,m4v,h264,hevc",
    "-i",
    request.url,
  ];
  const probe = Bun.spawn(
    [
      binary("ffprobe"),
      "-v",
      "error",
      "-show_entries",
      "stream=index,codec_name,codec_type,channels,width,height,pix_fmt,color_primaries,color_transfer,color_space,profile,avg_frame_rate:stream_disposition=attached_pic:format=format_name",
      "-of",
      "json",
      ...input,
    ],
    { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
  );
  child = probe;
  const json = await new Response(probe.stdout).text();
  if ((await probe.exited) !== 0) return 1;
  const { streams, format } = JSON.parse(json) as {
    streams: Stream[];
    format: { format_name: string };
  };
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition.attached_pic);
  const audios = streams.filter((s) => s.codec_type === "audio");
  const audio = audios.find((s) => s.index === request.audio) ?? audios[0];
  const subtitle = streams.find((s) => s.codec_type === "subtitle" && s.index === request.subtitle);
  const bitmap =
    subtitle &&
    ["hdmv_pgs_subtitle", "dvd_subtitle", "dvb_subtitle", "xsub"].includes(subtitle.codec_name);
  const [n, d] = video?.avg_frame_rate?.split("/").map(Number) ?? [];
  const hdr = hdrTransfer(video?.color_transfer);
  const compatibleVideo =
    !video ||
    (video.codec_name === "h264"
      ? ["High", "Main", "Baseline", "Constrained Baseline"].includes(video.profile ?? "")
      : ["av1", "vp9", "vp8"].includes(video.codec_name));
  const compatibleAudio =
    !audio || ["aac", "mp3", "opus", "flac", "vorbis", "pcm_s16le"].includes(audio.codec_name);
  const local =
    request.force ||
    hdr !== null ||
    !compatibleVideo ||
    !compatibleAudio ||
    audios.length > 1 ||
    !!subtitle ||
    (request.stereo && (audio?.channels ?? 0) > 2) ||
    !/^(mov|ogg|mp3|wav|flac)/.test(format.format_name);
  send({
    kind: "source",
    local,
    frameRate: n && d ? n / d : null,
    pixelFormat: video?.pix_fmt ?? null,
    primaries: video?.color_primaries ?? null,
    transfer: hdr ?? video?.color_transfer ?? null,
  });
  if (!local) return 0;
  // Wait for the element's GET so even a short clip cannot exit and drain stdout before it has a reader.
  await new Promise<void>((resolve) => control.once("line", () => resolve()));
  const filters: string[] = [];
  if (hdr !== null) {
    const help = Bun.spawn([binary("ffmpeg"), "-hide_banner", "-h", "filter=scale"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    child = help;
    const scale = await new Response(help.stdout).text();
    if ((await help.exited) !== 0) return 1;
    const display = request.display;
    if (
      display &&
      video?.width &&
      video.height &&
      !bitmap &&
      (video.width > display.width || video.height > display.height)
    )
      filters.push(
        `scale=${display.width}:${display.height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
      );
    filters.push(hdrToSdr(scale));
  }
  const args = [
    binary("ffmpeg"),
    "-nostdin",
    "-v",
    "quiet",
    "-threads",
    "4",
    "-filter_threads",
    hdr ? "6" : "2",
    "-filter_complex_threads",
    "4",
  ];
  if (request.position > 0) args.push("-ss", String(request.position));
  args.push(...input);
  if (video) {
    if (!hdr && !bitmap) filters.push("scale=ceil(iw/2)*2:ceil(ih/2)*2");
    if (bitmap)
      args.push(
        "-filter_complex",
        hdr
          ? `[0:${video.index}]${filters.join(",")}[picture];[picture][0:${subtitle.index}]overlay[v]`
          : `[0:${video.index}][0:${subtitle.index}]overlay[v]`,
        "-map",
        "[v]",
      );
    else args.push("-map", `0:${video.index}`);
    if (
      compatibleVideo &&
      !request.force &&
      !hdr &&
      !bitmap &&
      request.position === 0 &&
      video.codec_name === "h264"
    )
      args.push("-c:v", "copy");
    else
      args.push(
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
        ...(bitmap ? [] : ["-vf", filters.join(",")]),
      );
  }
  // A matrix alone leaves Chromium guessing the transfer curve for untagged SDR.
  if (video?.color_space === "bt709" && !video.color_primaries && !video.color_transfer)
    args.push(
      "-bsf:v",
      "h264_metadata=colour_primaries=1:transfer_characteristics=13:matrix_coefficients=1",
    );
  if (audio) {
    args.push("-map", `0:${audio.index}`);
    const downmix = request.stereo && (audio.channels ?? 0) > 2;
    if (!request.force && !downmix && request.position === 0 && audio.codec_name === "aac")
      args.push("-c:a", "copy");
    else {
      args.push("-c:a", "aac", "-b:a", request.stereo ? "192k" : "384k");
      if (downmix) args.push("-ac", "2");
    }
  }
  args.push(
    "-map_metadata",
    "-1",
    "-movflags",
    "empty_moov+default_base_moof+frag_keyframe",
    "-frag_duration",
    "500000",
    "-f",
    "mp4",
    "pipe:1",
  );
  if (subtitle && !bitmap)
    args.push("-map", `0:${subtitle.index}`, "-flush_packets", "1", "-f", "srt", "pipe:2");
  const encoder = Bun.spawn(args, { stdin: "ignore", stdout: "inherit", stderr: "pipe" });
  child = encoder;
  await captions(encoder.stderr);
  return encoder.exited;
}
