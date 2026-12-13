import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import {
  hdrToSdr,
  hdrTransfer,
  type MediaCommand,
  type PlaybackProcessing,
  type VideoFormat,
} from "@lumen/contracts";
import { type Acceleration, videoAcceleration, videoOptions } from "./VideoAcceleration";

export interface DecodeRequest {
  url: string;
  position: number;
  audio: number | null;
  subtitle: number | null;
  stereo: boolean;
  force: boolean;
  accelerate?: boolean;
  directory: string | null;
  display?: { width: number; height: number };
  videoCodec?: string | null;
  supports?: (type: string, fragmented: boolean) => Promise<boolean>;
  container?: string | null;
}

type Stream = {
  index: number;
  codec_name: string;
  codec_tag_string?: string;
  codec_type: string;
  tags?: { filename?: string };
  extradata_size?: number;
  channels?: number;
  channel_layout?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  profile?: string;
  level?: number;
  avg_frame_rate?: string;
  has_b_frames?: number;
  disposition: { attached_pic: number };
};

export interface SourceInfo {
  acceleration: Acceleration | null;
  local: boolean;
  canForceDecode: boolean;
  hasVideo: boolean;
  start: number;
  outputType: string | null;
  audioOrdinals: number[];
  frameRate: number | null;
  processing: PlaybackProcessing;
  inputVideo: VideoFormat | null;
  outputVideo: VideoFormat | null;
}
type Cue = Extract<MediaCommand, { kind: "cue" }>;
const run = promisify(execFile);
const tool = (directory: string | null, name: string) =>
  directory === null ? name : join(directory, process.platform === "win32" ? `${name}.exe` : name);

export async function ffmpegVersion(directory: string | null) {
  try {
    const { stdout } = await run(tool(directory, "ffmpeg"), ["-version"], {
      windowsHide: true,
      timeout: 3000,
    });
    return /ffmpeg version (\S+)/.exec(stdout)?.[1] ?? "Unavailable";
  } catch {
    return "Unavailable";
  }
}

const seconds = (value: string) =>
  value
    .replace(",", ".")
    .split(":")
    .reduce((n, part) => n * 60 + Number(part), 0);

async function captions(
  stream: Readable,
  position: number,
  ass: boolean,
  fontSizes: number[],
  send: (cue: Cue) => void,
) {
  // Send the script's styles once, with the first cue that survives the seek.
  let header: string | null = ass ? "" : null;
  let block = "";
  // FFmpeg writes attachments in stream order before the first subtitle packet.
  const fonts = fontSizes.map((size) => new Uint8Array(size));
  let index = 0,
    offset = 0;
  const decoder = new StringDecoder("utf8");
  for await (let bytes of stream) {
    while (bytes.length) {
      const font = fonts[index];
      if (!font) break;
      const count = Math.min(font.length - offset, bytes.length);
      font.set(bytes.subarray(0, count), offset);
      offset += count;
      bytes = bytes.subarray(count);
      if (offset === font.length) {
        index++;
        offset = 0;
      }
    }
    if (!bytes.length) continue;
    block += decoder.write(bytes).replaceAll("\r", "");
    if (block.length > 1024 * 1024) throw new Error("Subtitle cue too large");
    const parts = block.split(ass ? "\n" : "\n\n");
    block = parts.pop() ?? "";
    for (const cue of parts) {
      if (ass && !cue.startsWith("Dialogue:")) {
        if (header !== null && header.length + cue.length < 1024 * 1024) header += `${cue}\n`;
        continue;
      }
      const [, times, ...lines] = cue.split("\n");
      const [from, to] = ass ? cue.split(",", 3).slice(1) : (times?.split(" --> ") ?? []);
      if (!from || !to) continue;
      const start = Math.max(0, seconds(from) - position),
        end = seconds(to) - position;
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        send({
          kind: "cue",
          start,
          end,
          text: ass ? cue : lines.join("\n"),
          ...(header === null ? {} : { ass: { header, offset: position, fonts } }),
        });
        header = null;
      }
    }
  }
}

export const fragmentType = (
  video: boolean,
  audio: boolean,
  videoCodec = "avc1.640033",
  audioCodecs = ["mp4a.40.2"],
) =>
  `${video ? "video" : "audio"}/mp4; codecs="${[video && videoCodec, ...(audio ? audioCodecs : [])].filter(Boolean).join(", ")}"`;

function videoCodec(video: Stream) {
  const { codec_name, pix_fmt, profile, level } = video;
  if (pix_fmt !== "yuv420p" && pix_fmt !== "yuvj420p" && pix_fmt !== "yuv420p10le") return;
  const depth = pix_fmt === "yuv420p10le" ? "10" : "08";
  if (codec_name === "av1" && profile === "Main")
    return `av01.0.${String(level ?? 8).padStart(2, "0")}M.${depth}`;
  if (codec_name === "vp8" && depth === "08") return "vp8";
  if (codec_name === "vp9") {
    const id = depth === "10" ? 2 : 0;
    if (profile === `Profile ${id}`)
      return `vp09.0${id}.${level && level > 0 ? level : 10}.${depth}`;
  }
  if (codec_name === "hevc" && level && level > 0) {
    if (profile === "Main" && depth === "08") return `hvc1.1.6.L${level}.B0`;
    if (profile === "Main 10") return `hvc1.2.4.L${level}.B0`;
  }
  if (codec_name === "h264") {
    const suffix = level && level > 0 ? level.toString(16).padStart(2, "0") : "33";
    if (profile === "High 10") return `avc1.6e00${suffix}`;
    if (depth !== "08") return;
    if (profile === "High") return `avc1.6400${suffix}`;
    if (profile === "Main") return `avc1.4d00${suffix}`;
    if (profile === "Baseline" || profile === "Constrained Baseline") return `avc1.4200${suffix}`;
  }
}

const canCopySeek = (codec: string | null | undefined) => codec === "av1" || codec === "vp9";

// Do not start FFmpeg until the bridge has a reader. Bound the probe and keep the
// media on a backpressured pipe, even for an offline file.
export async function prepareSource(request: DecodeRequest, signal: AbortSignal) {
  const options = {
    signal,
    windowsHide: true,
    timeout: 15000,
    killSignal: "SIGKILL" as const,
    maxBuffer: 1024 * 1024,
  };
  const ffmpeg = tool(request.directory, "ffmpeg");
  // A library file cannot direct either tool to a playlist, local path or external resource.
  const input = [
    "-protocol_whitelist",
    "http,tcp",
    "-format_whitelist",
    "mov,matroska,webm,avi,mpeg,mpegts,mpegvideo,mxf,rm,asf,flv,ogg,mp3,flac,wav,aac,ac3,eac3,dts,aiff,ape,wv,opus,amr,m4v,h264,hevc",
    "-i",
    request.url,
  ];
  const subtitlePreroll = request.subtitle === null ? 0 : Math.min(request.position, 5);
  const probeH264 =
    !request.force &&
    request.position > 0 &&
    request.videoCodec === "h264" &&
    (!request.container || request.container === "mkv");
  // Include audio before the target even when it falls exactly on a keyframe.
  const preroll = probeH264 ? Math.max(0.25, subtitlePreroll) : subtitlePreroll;
  const seekAt = Math.max(0, request.position - preroll);
  const probeSeek = probeH264 || (canCopySeek(request.videoCodec) && !request.force && seekAt > 0);
  const { stdout: json } = await run(
    tool(request.directory, "ffprobe"),
    [
      "-v",
      "error",
      ...(probeSeek ? ["-read_intervals", `${seekAt.toFixed(6)}%+#32`] : []),
      "-show_entries",
      (probeSeek ? "packet=stream_index,pts_time,flags:" : "") +
        "stream=index,codec_name,codec_tag_string,codec_type,channels,channel_layout,width,height,pix_fmt,color_primaries,color_transfer,color_space,profile,level,avg_frame_rate,has_b_frames,extradata_size:stream_tags=filename:stream_disposition=attached_pic:format=format_name,start_time",
      "-of",
      "json",
      ...input,
    ],
    options,
  );
  const { streams, format, packets } = JSON.parse(json) as {
    packets?: { stream_index: number; pts_time?: string; flags?: string }[];
    streams: Stream[];
    format: { format_name: string; start_time?: string };
  };
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition.attached_pic);
  const audios = streams.filter((s) => s.codec_type === "audio");
  const audio = audios.find((s) => s.index === request.audio) ?? audios[0];
  const subtitle = streams.find((s) => s.codec_type === "subtitle" && s.index === request.subtitle);
  const bitmap =
    subtitle &&
    ["hdmv_pgs_subtitle", "dvd_subtitle", "dvb_subtitle", "xsub"].includes(subtitle.codec_name);
  const [n, d] = video?.avg_frame_rate?.split("/").map(Number) ?? [];
  const frameRate = n && d ? n / d : null;
  const hdr = hdrTransfer(video?.color_transfer);
  const codec = video && !request.force && !hdr && !bitmap ? videoCodec(video) : undefined;
  const webm =
    format.format_name.startsWith("matroska") &&
    (video?.codec_name === "vp8" || video?.codec_name === "vp9") &&
    (!audio || audio.codec_name === "opus" || audio.codec_name === "vorbis");
  const compatibleAudio =
    !audio || ["aac", "mp3", "opus", "flac", "vorbis", "pcm_s16le"].includes(audio.codec_name);
  const downmix = request.stereo && (audio?.channels ?? 0) > 2;
  const directCodec = video?.codec_tag_string === "hev1" ? codec?.replace("hvc1", "hev1") : codec;
  const direct =
    !request.force &&
    compatibleAudio &&
    audios.length <= 1 &&
    !subtitle &&
    !downmix &&
    (webm || /^(mov|ogg|mp3|wav|flac)/.test(format.format_name)) &&
    (!video ||
      (directCodec &&
        (await request.supports?.(
          `video/${webm ? "webm" : "mp4"}; codecs="${directCodec}"`,
          false,
        ))));
  const local = !direct;
  const copyAudio = !downmix && !!audio && ["aac", "opus", "flac"].includes(audio.codec_name);
  const audioType = (copy: boolean) => {
    if (copy && audio) return audio.codec_name === "aac" ? "mp4a.40.2" : audio.codec_name;
    return !request.force && audio && (downmix || (audio.channels ?? 0) <= 8)
      ? "flac"
      : "mp4a.40.2";
  };
  const packet = packets?.find((p) => p.stream_index === video?.index);
  const origin = Number(format.start_time);
  const keyframe = probeSeek ? Number(packet?.pts_time) : 0;
  const canSeek =
    request.position === 0 ||
    (format.format_name.startsWith("matroska") &&
      (probeSeek
        ? packet?.flags?.startsWith("K") === true && request.videoCodec === video?.codec_name
        : seekAt === 0) &&
      Math.abs(origin) <= (probeH264 ? 0.05 : 0.01) &&
      (!audio || copyAudio) &&
      keyframe >= 0 &&
      keyframe <= (probeH264 && seekAt === 0 ? 0.05 : seekAt) &&
      request.position - keyframe <= 15);
  // Leave room for reordered video DTS and priming audio before the first picture.
  const decodeLead = 0.5;
  const audioStart = Number(packets?.find((p) => p.stream_index === audio?.index)?.pts_time);
  const timedH264 =
    probeH264 &&
    video?.codec_name === "h264" &&
    keyframe <= request.position + origin &&
    frameRate !== null &&
    (video.has_b_frames ?? Infinity) / frameRate < decodeLead &&
    (!audio || (audioStart >= keyframe - decodeLead && audioStart <= request.position + origin));
  const copyVideo =
    local &&
    codec &&
    codec !== "vp8" &&
    canSeek &&
    (request.position === 0 || canCopySeek(video?.codec_name) || timedH264) &&
    (await request.supports?.(fragmentType(true, !!audio, codec, [audioType(copyAudio)]), true))
      ? codec
      : undefined;
  const h264Seek = !!copyVideo && timedH264;
  const start = h264Seek ? keyframe - origin - decodeLead : copyVideo ? keyframe : request.position;
  const keepAudio = !request.force && copyAudio && (request.position === 0 || !!copyVideo);
  // Fragmented MP4 carries FLAC without another lossy encode. Keep AAC as the
  // compatibility path when Chromium cannot play the first attempt.
  const encodeFlac = !keepAudio && audioType(keepAudio) === "flac";
  const tagSdr =
    (!copyVideo || video?.codec_name === "h264") &&
    video?.color_space === "bt709" &&
    !video.color_primaries &&
    !video.color_transfer;
  const inputVideo = video
    ? {
        pixelFormat: video.pix_fmt ?? null,
        colourPrimaries: video.color_primaries ?? null,
        colourTransfer: hdr ?? video.color_transfer ?? null,
      }
    : null;
  const videoAction = !video ? "none" : !local ? "original" : copyVideo ? "copy" : "h264";
  const audioAction = !audio
    ? "none"
    : !local
      ? "original"
      : keepAudio
        ? "copy"
        : encodeFlac
          ? "flac"
          : "aac";
  // Keep the selected track first. Bound the extra buffer and never encode unused audio.
  const alternates =
    request.force || !audio
      ? []
      : audios
          .filter(
            (other) =>
              other !== audio &&
              (other.channels === 1 || other.channels === 2) &&
              (other.codec_name === "opus" ||
                (other.codec_name === "aac" && other.profile === "LC" && !!other.extradata_size)),
          )
          .slice(0, 7);
  // Chromium requires a codec entry per track, including duplicate codecs.
  const audioCodecs = [
    audioType(keepAudio),
    ...alternates.map((other) => (other.codec_name === "opus" ? "opus" : "mp4a.40.2")),
  ];
  const info: SourceInfo = {
    acceleration: null,
    local,
    start,
    audioOrdinals: audio ? [audio.index, ...alternates.map((other) => other.index)] : [],
    hasVideo: !!video,
    canForceDecode: !local || !!copyVideo || keepAudio || encodeFlac || alternates.length > 0,
    outputType: local ? fragmentType(!!video, !!audio, copyVideo, audioCodecs) : null,
    frameRate,
    processing: {
      method: !local
        ? "direct"
        : videoAction === "h264" || audioAction === "aac" || audioAction === "flac"
          ? "local-encode"
          : "local-remux",
      video: videoAction,
      audio: audioAction,
    },
    inputVideo,
    outputVideo:
      local && inputVideo
        ? {
            pixelFormat: copyVideo ? inputVideo.pixelFormat : "yuv420p",
            colourPrimaries: hdr || tagSdr ? "bt709" : inputVideo.colourPrimaries,
            colourTransfer: hdr || tagSdr ? "iec61966-2-1" : inputVideo.colourTransfer,
          }
        : inputVideo,
  };
  if (!local) return { info, open: null };
  const filters: string[] = [];
  if (hdr !== null) {
    const { stdout: scale } = await run(ffmpeg, ["-hide_banner", "-h", "filter=scale"], options);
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
  // A line can start before the nearest video keyframe.
  const textPreroll = subtitle && !bitmap ? subtitlePreroll : 0;
  const inputStart = h264Seek ? Math.max(0, seekAt - origin) : request.position - textPreroll;
  if (copyVideo && !h264Seek && inputStart > 0) args.push("-seek_timestamp", "1");
  if (inputStart > 0) args.push("-ss", inputStart.toFixed(6));
  const ass = subtitle?.codec_name === "ass" || subtitle?.codec_name === "ssa";
  const fontSizes: number[] = [];
  if (ass) {
    let remaining = 16 * 1024 * 1024;
    for (const stream of streams) {
      if (
        stream.codec_type !== "attachment" ||
        !/\.(ttf|otf|ttc|otc)$/iu.test(stream.tags?.filename ?? "")
      )
        continue;
      const size = stream.extradata_size ?? 0;
      if (size <= 0 || size > remaining || fontSizes.length >= 64) continue;
      remaining -= size;
      fontSizes.push(size);
      args.push(`-dump_attachment:${stream.index}`, "pipe:2");
    }
  }
  if (video && !copyVideo && request.accelerate)
    info.acceleration = await videoAcceleration(ffmpeg, video, signal);
  const encoding =
    video && !copyVideo
      ? videoOptions(video, info.acceleration, info.frameRate, filters, !!bitmap)
      : null;
  args.push(...(encoding?.input ?? []), ...input);
  // FFmpeg can seek a GOP earlier than ffprobe for B-frames. Trim on the source
  // clock and write both tracks' decode times relative to the same origin.
  if (h264Seek)
    args.push(
      "-ss",
      String(start - inputStart),
      "-avoid_negative_ts",
      "disabled",
      "-use_editlist",
      "0",
    );
  // Cut copied alternates before the requested frame when video is re-encoded.
  else if (!copyVideo && (textPreroll > 0 || (inputStart > 0 && alternates.length)))
    args.push("-ss", String(textPreroll));
  if (video) {
    if (bitmap)
      args.push(
        "-filter_complex",
        filters.length
          ? `[0:${video.index}]${filters.join(",")}[picture];[picture][0:${subtitle.index}]overlay[v]`
          : `[0:${video.index}][0:${subtitle.index}]overlay[v]`,
        "-map",
        "[v]",
      );
    else args.push("-map", `0:${video.index}`);
    if (!encoding) {
      args.push("-c:v", "copy");
      if (video.codec_name === "hevc") args.push("-tag:v", "hvc1");
    } else {
      args.push(...encoding.output);
      if (!bitmap && filters.length) args.push("-vf", filters.join(","));
    }
  }
  // A matrix alone leaves Chromium guessing the transfer curve for untagged SDR.
  if (tagSdr)
    args.push(
      "-bsf:v",
      "h264_metadata=colour_primaries=1:transfer_characteristics=13:matrix_coefficients=1",
    );
  // ADTS carries the AAC configuration in the first packet. Wait for it before writing the MP4 header.
  const adts = keepAudio && audio?.codec_name === "aac" && !audio.extradata_size;
  if (audio) {
    args.push("-map", `0:${audio.index}`);
    if (keepAudio) {
      args.push("-c:a:0", "copy");
      if (adts) args.push("-bsf:a:0", "aac_adtstoasc");
    } else {
      if (encodeFlac)
        args.push("-c:a:0", "flac", "-sample_fmt:a:0", "s32", "-compression_level:a:0", "1");
      else args.push("-c:a:0", "aac", "-b:a:0", request.stereo ? "192k" : "384k");
      if (downmix) args.push("-ac:a:0", "2");
      // Chromium rejects the AAC program config element FFmpeg writes for 5.1(side).
      else if (!encodeFlac && audio.channel_layout === "5.1(side)")
        args.push("-channel_layout:a:0", "5.1");
    }
  }
  for (const [i, other] of alternates.entries())
    args.push("-map", `0:${other.index}`, `-c:a:${i + 1}`, "copy");
  // Wait for the first fragment so MP4 edit lists account for reordered frames and AAC priming.
  const moov = adts || (copyVideo && request.position === 0) ? "delay_moov" : "empty_moov";
  args.push(
    "-map_metadata",
    "-1",
    "-movflags",
    `${moov}+default_base_moof+frag_keyframe${h264Seek ? "+frag_discont" : ""}`,
    "-frag_duration",
    "500000",
    "-f",
    "mp4",
    "pipe:1",
  );
  if (subtitle && !bitmap)
    // Keep preroll on the source clock or the SRT muxer shifts every cue to avoid negative times.
    args.push(
      "-map",
      `0:${subtitle.index}`,
      "-output_ts_offset",
      String(inputStart),
      "-flush_packets",
      "1",
      // Preserve script resolution, margins, inline overrides and positioning through seeks.
      ...(ass ? ["-f", "ass", "-ignore_readorder", "1"] : ["-f", "srt"]),
      "pipe:2",
    );
  const open = (onCue: (cue: Cue) => void) => {
    signal.throwIfAborted();
    const child = spawn(ffmpeg, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      signal,
      killSignal: "SIGKILL",
    });
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    const output = Readable.from(
      (async function* () {
        try {
          yield* child.stdout;
          const code = await closed;
          if (code !== 0) throw new Error("FFmpeg could not decode this file");
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
      })(),
      { objectMode: false },
    );
    child.once("error", (error) => output.destroy(error));
    void captions(child.stderr, start, ass, fontSizes, onCue).catch((error: Error) =>
      output.destroy(error),
    );
    return output;
  };
  return { info, open };
}
