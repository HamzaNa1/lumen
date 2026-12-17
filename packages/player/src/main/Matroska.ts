import {
  defaultChannelLayout,
  isoColourMatrix,
  isoColourPrimaries,
  isoColourTransfer,
  parseAacConfig,
  parseAv1C,
  parseAvcC,
  parseFlacStreamInfo,
  parseHvcC,
  parseOpusHead,
  parseVpcC,
  type Stream,
} from "./CodecConfig";
import { MediaReader } from "./MediaReader";
import type { MediaFile } from "./media";

const ID_EBML = 0x1a45dfa3;
const ID_DOCTYPE = 0x4282;
const ID_SEGMENT = 0x18538067;
const ID_SEEKHEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEKID = 0x53ab;
const ID_SEEKPOSITION = 0x53ac;
const ID_INFO = 0x1549a966;
const ID_TIMESTAMPSCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACKENTRY = 0xae;
const ID_TRACKNUMBER = 0xd7;
const ID_TRACKTYPE = 0x83;
const ID_DEFAULTDURATION = 0x23e383;
const ID_CODECID = 0x86;
const ID_CODECPRIVATE = 0x63a2;
const ID_CODECDELAY = 0x56aa;
const ID_SEEKPREROLL = 0x56bb;
const ID_CONTENTENCODINGS = 0x6d80;
const ID_VIDEO = 0xe0;
const ID_PIXELWIDTH = 0xb0;
const ID_PIXELHEIGHT = 0xba;
const ID_COLOUR = 0x55b0;
const ID_MATRIX = 0x55b1;
const ID_RANGE = 0x55b9;
const ID_TRANSFER = 0x55ba;
const ID_PRIMARIES = 0x55bb;
const ID_AUDIO = 0xe1;
const ID_SAMPLINGFREQ = 0xb5;
const ID_OUTPUTSAMPLINGFREQ = 0x78b5;
const ID_CHANNELS = 0x9f;
const ID_ATTACHMENTS = 0x1941a469;
const ID_ATTACHEDFILE = 0x61a7;
const ID_FILENAME = 0x466e;
const ID_FILEDATA = 0x465c;
const ID_CUES = 0x1c53bb6b;
const ID_CUEPOINT = 0xbb;
const ID_CUETIME = 0xb3;
const ID_CUETRACKPOSITIONS = 0xb7;
const ID_CUETRACK = 0xf7;
const ID_CUECLUSTERPOSITION = 0xf1;
const ID_CUEDURATION = 0xb2;
export const ID_CLUSTER = 0x1f43b675;
export const ID_CLUSTERTIMESTAMP = 0xe7;
export const ID_SIMPLEBLOCK = 0xa3;
export const ID_BLOCKGROUP = 0xa0;
export const ID_BLOCK = 0xa1;
export const ID_BLOCKDURATION = 0x9b;
export const ID_DISCARDPADDING = 0x75a2;

const MAX_HEADER_ELEMENT = 4 * 1024 * 1024;
const MAX_CUES_BYTES = 16 * 1024 * 1024;

export interface EbmlHeader {
  readonly id: number;
  readonly size: number; // -1 for unknown size
  readonly headerLength: number;
}

export function readVintId(
  buf: Uint8Array,
  offset: number,
): { value: number; length: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset] ?? 0;
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 4 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > 4 || offset + length > buf.length) return null;
  let value = first;
  for (let i = 1; i < length; i++) value = value * 256 + (buf[offset + i] ?? 0);
  return { value, length };
}

export function readVintSize(
  buf: Uint8Array,
  offset: number,
): { value: number; length: number; unknown: boolean } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset] ?? 0;
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > 8 || offset + length > buf.length) return null;
  const firstBits = first & (mask - 1);
  let allOnes = firstBits === mask - 1;
  let value = firstBits;
  for (let i = 1; i < length; i++) {
    const byte = buf[offset + i] ?? 0;
    if (byte !== 0xff) allOnes = false;
    value = value * 256 + byte;
  }
  if (allOnes) return { value: -1, length, unknown: true };
  if (value > Number.MAX_SAFE_INTEGER) return null;
  return { value, length, unknown: false };
}

export function readEbmlHeader(buf: Uint8Array, offset: number): EbmlHeader | null {
  const id = readVintId(buf, offset);
  if (!id) return null;
  const size = readVintSize(buf, offset + id.length);
  if (!size) return null;
  return { id: id.value, size: size.value, headerLength: id.length + size.length };
}

export function readUint(buf: Uint8Array, offset: number, length: number): number {
  let value = 0;
  for (let i = 0; i < length; i++) value = value * 256 + (buf[offset + i] ?? 0);
  return value;
}

function readFloat(buf: Buffer, offset: number, length: number): number {
  if (length === 4) return buf.readFloatBE(offset);
  if (length === 8) return buf.readDoubleBE(offset);
  return 0;
}

export interface MatroskaTrack {
  readonly streamIndex: number;
  readonly number: number;
  readonly type: number; // 1=video, 2=audio, 17=subtitle
  readonly codecId: string;
  readonly codecPrivate: Buffer | null;
  readonly defaultDurationNs: number;
  readonly codecDelayNs: number;
  readonly seekPreRollNs: number;
  readonly encoded: boolean;
  readonly width: number;
  readonly height: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly colorPrimaries?: number | undefined;
  readonly colorTransfer?: number | undefined;
  readonly colorMatrix?: number | undefined;
  readonly colorRange?: number | undefined;
  readonly stream: Stream;
}

export interface MatroskaAttachment {
  readonly streamIndex: number;
  readonly filename: string;
  readonly dataOffset: number;
  readonly dataSize: number;
}

interface TimedTrack {
  readonly track: number;
  readonly durationTicks: number;
  readonly clusterOffset: number;
}

export interface CueEntry {
  readonly timeTicks: number;
  readonly clusterOffset: number; // absolute file byte offset
  readonly hasVideo: boolean;
  readonly timedTracks: readonly TimedTrack[] | undefined;
}

export interface MatroskaFile {
  readonly docType: string;
  readonly reader: MediaReader;
  readonly segmentDataOffset: number;
  readonly segmentEnd: number;
  readonly firstClusterOffset: number;
  readonly timestampScaleNs: number;
  readonly durationTicks: number | null;
  readonly tracks: readonly MatroskaTrack[];
  readonly attachments: readonly MatroskaAttachment[];
  readonly streams: Stream[];
  readonly cuesOffset: number | null;
  readonly hasCues: boolean;
  readonly firstPacketOriginSeconds: number | null;
  loadCues(signal: AbortSignal): Promise<readonly CueEntry[]>;
  findCue(
    timeSeconds: number,
    signal: AbortSignal,
    requireVideo?: boolean,
  ): Promise<CueEntry | null>;
}

function iterChildren(
  buf: Buffer,
  start: number,
  end: number,
  visit: (id: number, bodyStart: number, bodyEnd: number) => void,
) {
  let pos = start;
  while (pos < end) {
    const header = readEbmlHeader(buf, pos);
    if (!header || header.size < 0) break;
    const bodyStart = pos + header.headerLength;
    const bodyEnd = bodyStart + header.size;
    if (bodyEnd > end) break;
    visit(header.id, bodyStart, bodyEnd);
    pos = bodyEnd;
  }
}

function parseSeekHead(buf: Buffer, segmentDataOffset: number, positions: Map<number, number>) {
  iterChildren(buf, 0, buf.length, (id, start, end) => {
    if (id !== ID_SEEK) return;
    let targetId = -1;
    let targetPos = -1;
    iterChildren(buf, start, end, (cid, cs, ce) => {
      if (cid === ID_SEEKID && ce - cs <= 4) targetId = readUint(buf, cs, ce - cs);
      else if (cid === ID_SEEKPOSITION && ce - cs <= 8) targetPos = readUint(buf, cs, ce - cs);
    });
    if (targetId >= 0 && targetPos >= 0 && !positions.has(targetId))
      positions.set(targetId, segmentDataOffset + targetPos);
  });
}

function mapTrackCodec(track: {
  streamIndex: number;
  type: number;
  codecId: string;
  codecPrivate: Buffer | null;
  defaultDurationNs: number;
  width: number;
  height: number;
  sampleRate: number;
  channels: number;
  primaries?: number | undefined;
  transfer?: number | undefined;
  matrix?: number | undefined;
  range?: number | undefined;
}): Stream | null {
  const { codecId, codecPrivate } = track;
  const frameRate =
    track.defaultDurationNs > 0 ? `${Math.round(1_000_000_000)}/${track.defaultDurationNs}` : "0/0";
  const base: Partial<Stream> = {
    index: track.streamIndex,
    codec_tag_string: "[0][0][0][0]",
    avg_frame_rate: track.type === 1 ? frameRate : "0/0",
    ...(codecPrivate ? { extradata_size: codecPrivate.length } : {}),
    disposition: { attached_pic: 0 },
  };
  if (track.type === 1) {
    let codecName: string | null = null;
    let cfg: ReturnType<typeof parseAvcC> = null;
    if (codecId === "V_MPEG4/ISO/AVC") {
      codecName = "h264";
      cfg = codecPrivate ? parseAvcC(codecPrivate) : null;
      if (!cfg) return null;
    } else if (codecId === "V_MPEGH/ISO/HEVC") {
      codecName = "hevc";
      cfg = codecPrivate ? parseHvcC(codecPrivate) : null;
      if (!cfg) return null;
    } else if (codecId === "V_AV1") {
      codecName = "av1";
      cfg = codecPrivate ? parseAv1C(codecPrivate) : null;
      if (!cfg) return null;
    } else if (codecId === "V_VP9") {
      codecName = "vp9";
      cfg = codecPrivate ? parseVpcC(codecPrivate) : null;
      if (!cfg) return null;
    } else if (codecId === "V_VP8") {
      codecName = "vp8";
      cfg = { profile: "0", level: -99, pixFmt: "yuv420p", hasBFrames: 0 };
    } else {
      return null;
    }
    const colorPrimaries = isoColourPrimaries(track.primaries) ?? cfg.colorPrimaries;
    const colorTransfer = isoColourTransfer(track.transfer) ?? cfg.colorTransfer;
    const colorSpace = isoColourMatrix(track.matrix) ?? cfg.colorSpace;
    let pixFmt = cfg.pixFmt;
    if (track.range === 2 && pixFmt === "yuv420p") pixFmt = "yuvj420p";
    return {
      ...base,
      index: track.streamIndex,
      codec_name: codecName,
      codec_type: "video",
      width: track.width,
      height: track.height,
      ...(pixFmt ? { pix_fmt: pixFmt } : {}),
      ...(colorPrimaries ? { color_primaries: colorPrimaries } : {}),
      ...(colorTransfer ? { color_transfer: colorTransfer } : {}),
      ...(colorSpace ? { color_space: colorSpace } : {}),
      ...(cfg.profile ? { profile: cfg.profile } : {}),
      ...(cfg.level !== undefined ? { level: cfg.level } : {}),
      ...(cfg.hasBFrames !== undefined ? { has_b_frames: cfg.hasBFrames } : {}),
      disposition: { attached_pic: 0 },
    };
  }
  if (track.type === 2) {
    if (codecId === "A_AAC" || codecId.startsWith("A_AAC/")) {
      const cfg = codecPrivate ? parseAacConfig(codecPrivate) : null;
      const channels = cfg?.channels ?? track.channels;
      const layout = defaultChannelLayout(channels);
      return {
        ...base,
        index: track.streamIndex,
        codec_name: "aac",
        codec_type: "audio",
        channels,
        ...(layout ? { channel_layout: layout } : {}),
        ...(cfg?.profile
          ? { profile: cfg.profile }
          : codecId === "A_AAC/MPEG4/LC"
            ? { profile: "LC" }
            : {}),
        disposition: { attached_pic: 0 },
      };
    }
    if (codecId === "A_OPUS") {
      const cfg = codecPrivate ? parseOpusHead(codecPrivate) : null;
      const channels = cfg?.channels ?? track.channels;
      const layout = defaultChannelLayout(channels);
      return {
        ...base,
        index: track.streamIndex,
        codec_name: "opus",
        codec_type: "audio",
        channels,
        ...(layout ? { channel_layout: layout } : {}),
        disposition: { attached_pic: 0 },
      };
    }
    if (codecId === "A_FLAC") {
      const cfg = codecPrivate ? parseFlacStreamInfo(codecPrivate) : null;
      const channels = cfg?.channels ?? track.channels;
      const layout = defaultChannelLayout(channels);
      return {
        ...base,
        index: track.streamIndex,
        codec_name: "flac",
        codec_type: "audio",
        channels,
        ...(layout ? { channel_layout: layout } : {}),
        disposition: { attached_pic: 0 },
      };
    }
    if (codecId === "A_VORBIS") {
      const layout = defaultChannelLayout(track.channels);
      return {
        ...base,
        index: track.streamIndex,
        codec_name: "vorbis",
        codec_type: "audio",
        channels: track.channels,
        ...(layout ? { channel_layout: layout } : {}),
        disposition: { attached_pic: 0 },
      };
    }
    if (codecId === "A_MPEG/L3") {
      const layout = defaultChannelLayout(track.channels);
      return {
        ...base,
        index: track.streamIndex,
        codec_name: "mp3",
        codec_type: "audio",
        channels: track.channels,
        ...(layout ? { channel_layout: layout } : {}),
        disposition: { attached_pic: 0 },
      };
    }
    return null;
  }
  if (track.type === 17) {
    const codecName =
      codecId === "S_TEXT/UTF8"
        ? "subrip"
        : codecId === "S_TEXT/ASS" || codecId === "S_TEXT/SSA"
          ? "ass"
          : codecId === "S_HDMV/PGS"
            ? "hdmv_pgs_subtitle"
            : codecId === "S_VOBSUB"
              ? "dvd_subtitle"
              : codecId === "S_TEXT/WEBVTT"
                ? "webvtt"
                : codecId.toLowerCase();
    return {
      ...base,
      index: track.streamIndex,
      codec_name: codecName,
      codec_type: "subtitle",
      disposition: { attached_pic: 0 },
    };
  }
  return null;
}

function parseTracks(buf: Buffer): MatroskaTrack[] | null {
  const tracks: MatroskaTrack[] = [];
  let failed = false;
  iterChildren(buf, 0, buf.length, (id, start, end) => {
    if (failed || id !== ID_TRACKENTRY) return;
    let number = 0;
    let type = 0;
    let defaultDurationNs = 0;
    let codecId = "";
    let codecPrivate: Buffer | null = null;
    let codecDelayNs = 0;
    let seekPreRollNs = 0;
    let encoded = false;
    let width = 0;
    let height = 0;
    let sampleRate = 0;
    let outputSampleRate = 0;
    let channels = 1;
    let primaries: number | undefined;
    let transfer: number | undefined;
    let matrix: number | undefined;
    let range: number | undefined;

    iterChildren(buf, start, end, (cid, cs, ce) => {
      if (cid === ID_TRACKNUMBER) number = readUint(buf, cs, ce - cs);
      else if (cid === ID_TRACKTYPE) type = readUint(buf, cs, ce - cs);
      else if (cid === ID_DEFAULTDURATION) defaultDurationNs = readUint(buf, cs, ce - cs);
      else if (cid === ID_CODECID) codecId = buf.toString("ascii", cs, ce);
      else if (cid === ID_CODECPRIVATE) codecPrivate = Buffer.from(buf.subarray(cs, ce));
      else if (cid === ID_CODECDELAY) codecDelayNs = readUint(buf, cs, ce - cs);
      else if (cid === ID_SEEKPREROLL) seekPreRollNs = readUint(buf, cs, ce - cs);
      else if (cid === ID_CONTENTENCODINGS) encoded = true;
      else if (cid === ID_VIDEO) {
        iterChildren(buf, cs, ce, (vid, vs, ve) => {
          if (vid === ID_PIXELWIDTH) width = readUint(buf, vs, ve - vs);
          else if (vid === ID_PIXELHEIGHT) height = readUint(buf, vs, ve - vs);
          else if (vid === ID_COLOUR) {
            iterChildren(buf, vs, ve, (colId, colS, colE) => {
              if (colId === ID_PRIMARIES) primaries = readUint(buf, colS, colE - colS);
              else if (colId === ID_TRANSFER) transfer = readUint(buf, colS, colE - colS);
              else if (colId === ID_MATRIX) matrix = readUint(buf, colS, colE - colS);
              else if (colId === ID_RANGE) range = readUint(buf, colS, colE - colS);
            });
          }
        });
      } else if (cid === ID_AUDIO) {
        iterChildren(buf, cs, ce, (aid, as, ae) => {
          if (aid === ID_SAMPLINGFREQ) sampleRate = Math.round(readFloat(buf, as, ae - as));
          else if (aid === ID_OUTPUTSAMPLINGFREQ)
            outputSampleRate = Math.round(readFloat(buf, as, ae - as));
          else if (aid === ID_CHANNELS) channels = readUint(buf, as, ae - as);
        });
      }
    });

    if (encoded || number <= 0) {
      failed = true;
      return;
    }
    const effectiveRate = outputSampleRate > 0 ? outputSampleRate : sampleRate;
    const streamIndex = tracks.length;
    const stream = mapTrackCodec({
      streamIndex,
      type,
      codecId,
      codecPrivate,
      defaultDurationNs,
      width,
      height,
      sampleRate: effectiveRate,
      channels,
      primaries,
      transfer,
      matrix,
      range,
    });
    if (!stream) {
      failed = true;
      return;
    }
    tracks.push({
      streamIndex,
      number,
      type,
      codecId,
      codecPrivate,
      defaultDurationNs,
      codecDelayNs,
      seekPreRollNs,
      encoded,
      width,
      height,
      sampleRate: effectiveRate,
      channels: stream.channels ?? channels,
      colorPrimaries: primaries,
      colorTransfer: transfer,
      colorMatrix: matrix,
      colorRange: range,
      stream,
    });
  });
  return failed || tracks.length === 0 ? null : tracks;
}

async function indexAttachments(
  reader: MediaReader,
  start: number,
  end: number,
  startIndex: number,
  signal: AbortSignal,
): Promise<{ readonly streams: Stream[]; readonly attachments: MatroskaAttachment[] }> {
  const streams: Stream[] = [];
  const attachments: MatroskaAttachment[] = [];
  let pos = start;
  while (pos < end && attachments.length < 256) {
    const head = await reader.read(pos, 16, signal);
    const el = readEbmlHeader(head, 0);
    if (!el || el.size < 0) break;
    const itemStart = pos + el.headerLength;
    const itemEnd = itemStart + el.size;
    if (itemEnd > end) break;
    if (el.id === ID_ATTACHEDFILE) {
      let filename: string | undefined;
      let dataOffset = -1;
      let dataSize = 0;
      let cpos = itemStart;
      while (cpos < itemEnd) {
        const chead = await reader.read(cpos, 16, signal);
        const cel = readEbmlHeader(chead, 0);
        if (!cel || cel.size < 0) break;
        const cs = cpos + cel.headerLength;
        const ce = cs + cel.size;
        if (ce > itemEnd) break;
        if (cel.id === ID_FILENAME && cel.size <= 4096) {
          const nameBuf = await reader.readExact(cs, cel.size, signal);
          if (nameBuf) filename = nameBuf.toString("utf8");
        } else if (cel.id === ID_FILEDATA) {
          dataOffset = cs;
          dataSize = cel.size;
        }
        cpos = ce;
      }
      const streamIndex = startIndex + streams.length;
      streams.push({
        index: streamIndex,
        codec_name: "ttf",
        codec_type: "attachment",
        ...(filename ? { tags: { filename } } : {}),
        extradata_size: dataSize,
        disposition: { attached_pic: 0 },
      });
      if (filename && dataOffset >= 0 && dataSize > 0) {
        attachments.push({ streamIndex, filename, dataOffset, dataSize });
      }
    }
    pos = itemEnd;
  }
  return { streams, attachments };
}

function parseCues(buf: Buffer, segmentDataOffset: number, videoTrackNumber: number): CueEntry[] {
  const cues: CueEntry[] = [];
  iterChildren(buf, 0, buf.length, (id, start, end) => {
    if (id !== ID_CUEPOINT) return;
    let timeTicks = -1;
    let clusterRel = -1;
    let fallbackClusterRel = -1;
    let timedTracks: TimedTrack[] | undefined;
    iterChildren(buf, start, end, (cid, cs, ce) => {
      if (cid === ID_CUETIME) timeTicks = readUint(buf, cs, ce - cs);
      else if (cid === ID_CUETRACKPOSITIONS) {
        let track = -1;
        let pos = -1;
        let ticks = 0;
        iterChildren(buf, cs, ce, (pid, ps, pe) => {
          if (pid === ID_CUETRACK) track = readUint(buf, ps, pe - ps);
          else if (pid === ID_CUECLUSTERPOSITION) pos = readUint(buf, ps, pe - ps);
          else if (pid === ID_CUEDURATION && pe - ps <= 8) ticks = readUint(buf, ps, pe - ps);
        });
        if (pos >= 0) {
          if (ticks > 0 && Number.isSafeInteger(ticks)) {
            timedTracks ??= [];
            timedTracks.push({
              track,
              durationTicks: ticks,
              clusterOffset: segmentDataOffset + pos,
            });
          }
          if (track === videoTrackNumber) clusterRel = pos;
          else if (fallbackClusterRel < 0) fallbackClusterRel = pos;
        }
      }
    });
    const rel = clusterRel >= 0 ? clusterRel : fallbackClusterRel;
    if (timeTicks >= 0 && rel >= 0)
      cues.push({
        timeTicks,
        clusterOffset: segmentDataOffset + rel,
        hasVideo: clusterRel >= 0,
        timedTracks,
      });
  });
  cues.sort((a, b) => a.timeTicks - b.timeTicks);
  return cues;
}

async function readElementBody(
  reader: MediaReader,
  offset: number,
  expectedId: number,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer | null> {
  const head = await reader.read(offset, 16, signal);
  const header = readEbmlHeader(head, 0);
  if (!header || header.id !== expectedId || header.size < 0 || header.size > maxBytes) return null;
  return reader.readExact(offset + header.headerLength, header.size, signal);
}

// The presentation clock starts at the earliest block, before subtracting audio codec delay.
async function probeFirstClusterOrigin(
  reader: MediaReader,
  clusterOffset: number,
  timestampScaleNs: number,
  signal: AbortSignal,
): Promise<number | null> {
  const buf = await reader.read(clusterOffset, 16 * 1024, signal);
  const cluster = readEbmlHeader(buf, 0);
  if (!cluster || cluster.id !== ID_CLUSTER) return null;
  const limit =
    cluster.size < 0 ? buf.length : Math.min(buf.length, cluster.headerLength + cluster.size);
  let pos = cluster.headerLength;
  let clusterTime = 0;
  let minPts: number | null = null;
  let seenBlocks = 0;
  while (pos < limit && seenBlocks < 12) {
    const el = readEbmlHeader(buf, pos);
    if (!el || el.size < 0) break;
    const bodyStart = pos + el.headerLength;
    const bodyEnd = bodyStart + el.size;
    if (el.id === ID_CLUSTERTIMESTAMP) {
      if (bodyEnd > limit) break;
      clusterTime = readUint(buf, bodyStart, el.size);
    } else if (el.id === ID_SIMPLEBLOCK) {
      const trackVint = readVintSize(buf, bodyStart);
      if (trackVint && bodyStart + trackVint.length + 3 <= limit) {
        const rel = buf.readInt16BE(bodyStart + trackVint.length);
        const pts = ((clusterTime + rel) * timestampScaleNs) / 1e9;
        if (minPts === null || pts < minPts) minPts = pts;
        seenBlocks++;
      }
      if (bodyEnd > limit) break;
    } else if (el.id === ID_BLOCKGROUP) {
      if (bodyEnd > limit) break;
      iterChildren(buf, bodyStart, bodyEnd, (bid, bs, be) => {
        if (bid !== ID_BLOCK) return;
        const trackVint = readVintSize(buf, bs);
        if (trackVint && bs + trackVint.length + 3 <= be) {
          const rel = buf.readInt16BE(bs + trackVint.length);
          const pts = ((clusterTime + rel) * timestampScaleNs) / 1e9;
          if (minPts === null || pts < minPts) minPts = pts;
          seenBlocks++;
        }
      });
    } else if (bodyEnd > limit) {
      break;
    }
    pos = bodyEnd;
  }
  return minPts;
}

export async function openMatroska(
  file: MediaFile,
  signal: AbortSignal,
): Promise<MatroskaFile | null> {
  const reader = new MediaReader(file);
  if (reader.size < 32) return null;
  const probeBuf = await reader.read(0, 64 * 1024, signal);
  if (probeBuf.length < 16) return null;
  const ebml = readEbmlHeader(probeBuf, 0);
  if (!ebml || ebml.id !== ID_EBML || ebml.size < 0) return null;
  const ebmlEnd = ebml.headerLength + ebml.size;
  if (ebmlEnd > probeBuf.length) return null;
  let docType = "matroska";
  iterChildren(probeBuf, ebml.headerLength, ebmlEnd, (id, start, end) => {
    if (id === ID_DOCTYPE) docType = probeBuf.toString("ascii", start, end);
  });
  if (docType !== "matroska" && docType !== "webm") return null;

  const segHeader = readEbmlHeader(probeBuf, ebmlEnd);
  if (!segHeader || segHeader.id !== ID_SEGMENT) return null;
  const segmentDataOffset = ebmlEnd + segHeader.headerLength;
  const segmentEnd =
    segHeader.size < 0 ? reader.size : Math.min(reader.size, segmentDataOffset + segHeader.size);

  const seekPositions = new Map<number, number>();
  let infoBuf: Buffer | null = null;
  let tracksBuf: Buffer | null = null;
  let attachmentsSpan: { readonly start: number; readonly end: number } | null = null;
  let cuesBuf: Buffer | null = null;
  let firstClusterOffset = -1;

  let pos = segmentDataOffset;
  for (let i = 0; i < 64 && pos < segmentEnd; i++) {
    const head = await reader.read(pos, 16, signal);
    const el = readEbmlHeader(head, 0);
    if (!el) break;
    if (el.id === ID_CLUSTER) {
      firstClusterOffset = pos;
      break;
    }
    if (el.size < 0) break;
    const bodyStart = pos + el.headerLength;
    const bodyEnd = bodyStart + el.size;
    if (bodyEnd > segmentEnd) break;
    if (el.id === ID_SEEKHEAD && el.size <= MAX_HEADER_ELEMENT) {
      const data = await reader.readExact(bodyStart, el.size, signal);
      if (data) parseSeekHead(data, segmentDataOffset, seekPositions);
    } else if (el.id === ID_INFO && el.size <= MAX_HEADER_ELEMENT) {
      infoBuf = await reader.readExact(bodyStart, el.size, signal);
    } else if (el.id === ID_TRACKS && el.size <= MAX_HEADER_ELEMENT) {
      tracksBuf = await reader.readExact(bodyStart, el.size, signal);
    } else if (el.id === ID_ATTACHMENTS) {
      attachmentsSpan = { start: bodyStart, end: bodyEnd };
    } else if (el.id === ID_CUES && el.size <= MAX_CUES_BYTES) {
      cuesBuf = await reader.readExact(bodyStart, el.size, signal);
    }
    pos = bodyEnd;
  }

  // Follow secondary SeekHead if needed.
  const infoAt = seekPositions.get(ID_INFO);
  if (!infoBuf && infoAt !== undefined)
    infoBuf = await readElementBody(reader, infoAt, ID_INFO, MAX_HEADER_ELEMENT, signal);
  const tracksAt = seekPositions.get(ID_TRACKS);
  if (!tracksBuf && tracksAt !== undefined)
    tracksBuf = await readElementBody(reader, tracksAt, ID_TRACKS, MAX_HEADER_ELEMENT, signal);
  if (!tracksBuf || firstClusterOffset < 0) return null;

  let timestampScaleNs = 1_000_000;
  let durationTicks: number | null = null;
  if (infoBuf) {
    const info = infoBuf;
    iterChildren(info, 0, info.length, (id, start, end) => {
      if (id === ID_TIMESTAMPSCALE) timestampScaleNs = readUint(info, start, end - start);
      else if (id === ID_DURATION) durationTicks = readFloat(info, start, end - start);
    });
  }
  if (timestampScaleNs <= 0) return null;

  const tracks = parseTracks(tracksBuf);
  if (!tracks) return null;

  // Index attachment metadata without reading embedded font payloads into memory.
  const hasAss = tracks.some((t) => t.stream.codec_name === "ass");
  const attachAt = seekPositions.get(ID_ATTACHMENTS);
  if (!attachmentsSpan && hasAss && attachAt !== undefined) {
    const head = await reader.read(attachAt, 16, signal);
    const header = readEbmlHeader(head, 0);
    if (header && header.id === ID_ATTACHMENTS && header.size >= 0) {
      const start = attachAt + header.headerLength;
      const end = Math.min(segmentEnd, start + header.size);
      attachmentsSpan = { start, end };
    }
  }

  const streams: Stream[] = tracks.map((t) => t.stream);
  let attachments: readonly MatroskaAttachment[] = [];
  if (attachmentsSpan) {
    const indexed = await indexAttachments(
      reader,
      attachmentsSpan.start,
      attachmentsSpan.end,
      streams.length,
      signal,
    );
    streams.push(...indexed.streams);
    attachments = indexed.attachments;
  }

  const videoTrack = tracks.find((t) => t.type === 1);
  const cuesOffset = seekPositions.get(ID_CUES) ?? null;
  let cachedCues: readonly CueEntry[] | null = cuesBuf
    ? parseCues(cuesBuf, segmentDataOffset, videoTrack?.number ?? -1)
    : null;

  const firstPacketOriginSeconds = await probeFirstClusterOrigin(
    reader,
    firstClusterOffset,
    timestampScaleNs,
    signal,
  );

  const loadCues = async (loadSignal: AbortSignal): Promise<readonly CueEntry[]> => {
    if (cachedCues !== null) return cachedCues;
    if (cuesOffset === null) {
      cachedCues = [];
      return cachedCues;
    }
    const data = await readElementBody(reader, cuesOffset, ID_CUES, MAX_CUES_BYTES, loadSignal);
    cachedCues = data ? parseCues(data, segmentDataOffset, videoTrack?.number ?? -1) : [];
    return cachedCues;
  };

  const findCue = async (
    timeSeconds: number,
    loadSignal: AbortSignal,
    requireVideo = false,
  ): Promise<CueEntry | null> => {
    const cues = await loadCues(loadSignal);
    if (cues.length === 0) return null;
    const targetTicks = (timeSeconds * 1e9) / timestampScaleNs;
    let lo = 0;
    let hi = cues.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const entry = cues[mid];
      if (!entry) break;
      if (entry.timeTicks <= targetTicks) lo = mid + 1;
      else hi = mid - 1;
    }
    // A subtitle cue can point into a cluster with no random access picture.
    if (requireVideo) {
      while (hi >= 0 && !cues[hi]?.hasVideo) hi--;
      return cues[hi] ?? null;
    }
    return cues[hi] ?? cues[0] ?? null;
  };

  return {
    docType,
    reader,
    segmentDataOffset,
    segmentEnd,
    firstClusterOffset,
    timestampScaleNs,
    durationTicks,
    tracks,
    attachments,
    streams,
    cuesOffset,
    hasCues: cachedCues !== null ? cachedCues.length > 0 : cuesOffset !== null,
    firstPacketOriginSeconds,
    loadCues,
    findCue,
  };
}
