import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { hdrToSdr, hdrTransfer, type PlaybackProcessing, type VideoFormat } from "@lumen/contracts";
import type { MediaFile } from "../media-store/MediaFile";
import { type MatroskaFile, type MatroskaTrack, openMatroska } from "./Matroska";
import { planMatroskaRemux } from "./MatroskaRemuxer";
import { probeMp4 } from "./Mp4Probe";
import { SubtitleReader } from "./SubtitleReader";
import { type Acceleration, videoAcceleration, videoOptions } from "./VideoAcceleration";

export interface RemuxContext {
  readonly mkv: MatroskaFile;
  readonly video: MatroskaTrack | null;
  readonly audios: readonly MatroskaTrack[];
}

export interface DecodeRequest {
  url: string;
  position: number;
  audio: number | null;
  stereo: boolean;
  force: boolean;
  accelerate?: boolean;
  directory: string | null;
  display?: { width: number; height: number };
  videoCodec?: string | null;
  supports?: (type: string, fragmented: boolean) => Promise<boolean>;
  container?: string | null;
  file?: MediaFile | null;
  matroska?: MatroskaFile | null;
}

export type Stream = {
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
  start_time?: string;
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
  const container = request.container?.toLowerCase() ?? null;
  let matroska: MatroskaFile | null = request.matroska ?? null;
  if (!request.force && request.file) {
    if (matroska === null && (!container || container === "mkv" || container === "webm")) {
      matroska = await openMatroska(request.file, signal);
    }
    if (matroska !== null) {
      const fast = await tryFastMatroska(matroska, request, ffmpeg, input, signal);
      if (fast !== null) return fast;
    } else if (!container || ["mp4", "m4v", "m4a", "mov"].includes(container)) {
      const mp4 = await probeMp4(request.file, signal);
      if (mp4 !== null) {
        const fast = await tryFastDirect(mp4.format, mp4.streams, request, ffmpeg, input);
        if (fast !== null) return fast;
      }
    }
  }
  const probeH264 =
    !request.force &&
    request.position > 0 &&
    request.videoCodec === "h264" &&
    (!request.container || request.container === "mkv");
  // Allow one AAC packet at 8 kHz. FFmpeg also seeks back for reordered video,
  // so a longer lead can make it fetch the entire preceding group of pictures.
  const preroll = probeH264 ? 1024 / 8000 : 0;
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
        "stream=index,codec_name,codec_tag_string,codec_type,channels,channel_layout,width,height,pix_fmt,color_primaries,color_transfer,color_space,profile,level,avg_frame_rate,has_b_frames,extradata_size,start_time:stream_tags=filename:stream_disposition=attached_pic:format=format_name,start_time",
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
  const subtitles = new SubtitleReader(ffmpeg, input, streams);
  const [n, d] = video?.avg_frame_rate?.split("/").map(Number) ?? [];
  const frameRate = n && d ? n / d : null;
  const hdr = hdrTransfer(video?.color_transfer);
  const codec = video && !request.force && !hdr ? videoCodec(video) : undefined;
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
  if (!local)
    return { info, open: null, subtitles, matroska, remuxer: null as RemuxContext | null };
  const filters: string[] = [];
  if (hdr !== null) {
    const { stdout: scale } = await run(ffmpeg, ["-hide_banner", "-h", "filter=scale"], options);
    const display = request.display;
    if (
      display &&
      video?.width &&
      video.height &&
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
  const inputStart = h264Seek ? Math.max(0, seekAt - origin) : request.position;
  // FFmpeg 6 counts negative audio priming as the file start and shifts the first picture forward.
  if (copyVideo && request.position === 0 && origin < 0 && Number(video?.start_time) === 0)
    args.push("-copyts");
  if (copyVideo && !h264Seek && inputStart > 0) args.push("-seek_timestamp", "1");
  if (inputStart > 0) args.push("-ss", inputStart.toFixed(6));
  if (video && !copyVideo && request.accelerate)
    info.acceleration = await videoAcceleration(ffmpeg, video, signal);
  const encoding =
    video && !copyVideo ? videoOptions(video, info.acceleration, info.frameRate, filters) : null;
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
  else if (!copyVideo && inputStart > 0 && alternates.length) args.push("-ss", "0");
  if (video) {
    args.push("-map", `0:${video.index}`);
    if (!encoding) {
      args.push("-c:v", "copy");
      if (video.codec_name === "hevc") args.push("-tag:v", "hvc1");
    } else {
      args.push(...encoding.output);
      if (filters.length) args.push("-vf", filters.join(","));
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
  const open = () => {
    signal.throwIfAborted();
    const child = spawn(ffmpeg, args, {
      stdio: ["ignore", "pipe", "ignore"],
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
    return output;
  };
  return { info, open, subtitles, matroska, remuxer: null as RemuxContext | null };
}

async function tryFastDirect(
  format: { readonly format_name: string; readonly start_time?: string },
  streams: Stream[],
  request: DecodeRequest,
  ffmpeg: string,
  input: string[],
) {
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition.attached_pic);
  const audios = streams.filter((s) => s.codec_type === "audio");
  const audio = audios.find((s) => s.index === request.audio) ?? audios[0];
  const [n, d] = video?.avg_frame_rate?.split("/").map(Number) ?? [];
  const frameRate = n && d ? n / d : null;
  const hdr = hdrTransfer(video?.color_transfer);
  const codec = video && !request.force && !hdr ? videoCodec(video) : undefined;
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
    !downmix &&
    (webm || /^(mov|ogg|mp3|wav|flac)/.test(format.format_name)) &&
    (!video ||
      (directCodec &&
        (await request.supports?.(
          `video/${webm ? "webm" : "mp4"}; codecs="${directCodec}"`,
          false,
        ))));
  if (!direct) return null;
  const inputVideo = video
    ? {
        pixelFormat: video.pix_fmt ?? null,
        colourPrimaries: video.color_primaries ?? null,
        colourTransfer: hdr ?? video.color_transfer ?? null,
      }
    : null;
  const info: SourceInfo = {
    acceleration: null,
    local: false,
    start: 0,
    audioOrdinals: audio ? [audio.index] : [],
    hasVideo: !!video,
    canForceDecode: true,
    outputType: null,
    frameRate,
    processing: {
      method: "direct",
      video: video ? "original" : "none",
      audio: audio ? "original" : "none",
    },
    inputVideo,
    outputVideo: inputVideo,
  };
  return {
    info,
    open: null,
    subtitles: new SubtitleReader(ffmpeg, input, streams),
    matroska: null as MatroskaFile | null,
    remuxer: null as RemuxContext | null,
  };
}

async function tryFastMatroska(
  mkv: MatroskaFile,
  request: DecodeRequest,
  ffmpeg: string,
  input: string[],
  signal: AbortSignal,
) {
  const format = {
    format_name: "matroska,webm",
    start_time: String(mkv.firstPacketOriginSeconds ?? 0),
  };
  const direct = await tryFastDirect(format, mkv.streams, request, ffmpeg, input);
  if (direct !== null) return { ...direct, matroska: mkv };

  const streams = mkv.streams;
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition.attached_pic);
  const audios = streams.filter((s) => s.codec_type === "audio");
  const audio = audios.find((s) => s.index === request.audio) ?? audios[0];
  const [n, d] = video?.avg_frame_rate?.split("/").map(Number) ?? [];
  const frameRate = n && d ? n / d : null;
  const hdr = hdrTransfer(video?.color_transfer);
  if (hdr !== null) return null;
  const codec = video ? videoCodec(video) : undefined;
  if (video && (!codec || codec === "vp8")) return null;
  const downmix = request.stereo && (audio?.channels ?? 0) > 2;
  const copyAudio = !downmix && !!audio && ["aac", "opus", "flac"].includes(audio.codec_name);
  if (audio && !copyAudio) return null;
  const tagSdr = video?.color_space === "bt709" && !video.color_primaries && !video.color_transfer;
  if (tagSdr) return null;
  const audioType = audio?.codec_name === "aac" ? "mp4a.40.2" : (audio?.codec_name ?? "mp4a.40.2");
  if (video && !(await request.supports?.(fragmentType(true, !!audio, codec, [audioType]), true)))
    return null;

  const alternates = !audio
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
  const videoTrack = video ? (mkv.tracks.find((t) => t.streamIndex === video.index) ?? null) : null;
  const audioTracks: MatroskaTrack[] = [];
  for (const s of audio ? [audio, ...alternates] : []) {
    const found = mkv.tracks.find((t) => t.streamIndex === s.index);
    if (!found) return null;
    audioTracks.push(found);
  }
  const plan = await planMatroskaRemux({
    mkv,
    video: videoTrack,
    audios: audioTracks,
    position: request.position,
    signal,
  });
  if (plan === null) return null;

  const audioCodecs = [
    audioType,
    ...alternates.map((other) => (other.codec_name === "opus" ? "opus" : "mp4a.40.2")),
  ];
  const inputVideo = video
    ? {
        pixelFormat: video.pix_fmt ?? null,
        colourPrimaries: video.color_primaries ?? null,
        colourTransfer: video.color_transfer ?? null,
      }
    : null;
  const info: SourceInfo = {
    acceleration: null,
    local: true,
    start: plan.start,
    audioOrdinals: audio ? [audio.index, ...alternates.map((other) => other.index)] : [],
    hasVideo: !!video,
    canForceDecode: true,
    outputType: fragmentType(!!video, !!audio, codec, audioCodecs),
    frameRate,
    processing: {
      method: "local-remux",
      video: video ? "copy" : "none",
      audio: audio ? "copy" : "none",
    },
    inputVideo,
    outputVideo: inputVideo,
  };
  return {
    info,
    open: plan.open,
    subtitles: new SubtitleReader(ffmpeg, input, streams),
    matroska: mkv,
    remuxer: { mkv, video: videoTrack, audios: audioTracks } satisfies RemuxContext,
  };
}
