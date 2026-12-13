import { hdrTransfer } from "@lumen/contracts";
import type { MediaFile } from "../media-store/MediaFile";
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
  parseVpcC,
  type VideoConfigInfo,
} from "./CodecConfig";
import type { Stream } from "./FFmpeg";
import { MediaReader } from "./MediaReader";

const MAX_MOOV_BYTES = 16 * 1024 * 1024;
const MAX_TOP_BOXES = 64;

interface Box {
  readonly type: string;
  readonly start: number;
  readonly headerSize: number;
  readonly end: number;
}

function readBoxHeader(buf: Buffer, offset: number, limit: number): Box | null {
  if (offset + 8 > limit) return null;
  let size = buf.readUInt32BE(offset);
  const type = buf.toString("ascii", offset + 4, offset + 8);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > limit) return null;
    const big = buf.readBigUInt64BE(offset + 8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(big);
    headerSize = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (size < headerSize || offset + size > limit) return null;
  return { type, start: offset, headerSize, end: offset + size };
}

function iterBoxes(buf: Buffer, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    const box = readBoxHeader(buf, pos, end);
    if (!box) break;
    boxes.push(box);
    pos = box.end;
  }
  return boxes;
}

function findBox(buf: Buffer, start: number, end: number, type: string): Box | null {
  let pos = start;
  while (pos + 8 <= end) {
    const box = readBoxHeader(buf, pos, end);
    if (!box) return null;
    if (box.type === type) return box;
    pos = box.end;
  }
  return null;
}

function parseEsds(
  buf: Buffer,
  start: number,
  end: number,
): { objectType: number; config: Buffer } | null {
  let pos = start + 4; // version + flags
  const readSize = () => {
    let size = 0;
    for (let i = 0; i < 4 && pos < end; i++) {
      const byte = buf[pos++] ?? 0;
      size = (size << 7) | (byte & 0x7f);
      if ((byte & 0x80) === 0) return size;
    }
    return size;
  };
  while (pos < end) {
    const tag = buf[pos++] ?? 0;
    const len = readSize();
    const blockEnd = Math.min(end, pos + len);
    if (tag === 0x03) {
      if (pos + 3 > blockEnd) return null;
      const flags = buf[pos + 2] ?? 0;
      pos += 3;
      if (flags & 0x80) pos += 2;
      if (flags & 0x40) pos += 1 + (buf[pos] ?? 0);
      if (flags & 0x20) pos += 2;
      continue;
    }
    if (tag === 0x04) {
      if (pos + 13 > blockEnd) return null;
      const objectType = buf[pos] ?? 0;
      pos += 13;
      let config: Buffer = Buffer.alloc(0);
      if (pos < blockEnd && buf[pos] === 0x05) {
        pos += 1;
        const cfgLen = readSize();
        config = buf.subarray(pos, Math.min(blockEnd, pos + cfgLen));
      }
      return { objectType, config };
    }
    pos = blockEnd;
  }
  return null;
}

function parseColr(buf: Buffer, start: number, end: number): Partial<VideoConfigInfo> {
  if (end - start < 11) return {};
  if (buf.toString("ascii", start, start + 4) !== "nclx") return {};
  const primaries = isoColourPrimaries(buf.readUInt16BE(start + 4));
  const transfer = isoColourTransfer(buf.readUInt16BE(start + 6));
  const matrix = isoColourMatrix(buf.readUInt16BE(start + 8));
  return {
    ...(primaries ? { colorPrimaries: primaries } : {}),
    ...(transfer ? { colorTransfer: transfer } : {}),
    ...(matrix ? { colorSpace: matrix } : {}),
  };
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function parseFrameRate(stbl: Buffer, start: number, end: number, timescale: number): string {
  const stts = findBox(stbl, start, end, "stts");
  if (!stts || stts.end - (stts.start + stts.headerSize) < 8 || timescale <= 0) return "0/0";
  const base = stts.start + stts.headerSize;
  const count = stbl.readUInt32BE(base + 4);
  let samples = 0;
  let deltaSum = 0;
  let pos = base + 8;
  for (let i = 0; i < count && pos + 8 <= stts.end; i++, pos += 8) {
    const sc = stbl.readUInt32BE(pos);
    const sd = stbl.readUInt32BE(pos + 4);
    samples += sc;
    deltaSum += sc * sd;
  }
  if (samples <= 0 || deltaSum <= 0) return "0/0";
  const num = samples * timescale;
  const div = gcd(num, deltaSum);
  return `${Math.round(num / div)}/${Math.round(deltaSum / div)}`;
}

function parseTrack(moov: Buffer, trak: Box, index: number): Stream | "skip" | null {
  const mdia = findBox(moov, trak.start + trak.headerSize, trak.end, "mdia");
  if (!mdia) return null;
  const hdlr = findBox(moov, mdia.start + mdia.headerSize, mdia.end, "hdlr");
  if (!hdlr || hdlr.end - (hdlr.start + hdlr.headerSize) < 12) return null;
  const handler = moov.toString(
    "ascii",
    hdlr.start + hdlr.headerSize + 8,
    hdlr.start + hdlr.headerSize + 12,
  );
  if (handler !== "vide" && handler !== "soun") {
    if (handler === "tmcd" || handler === "hint" || handler === "meta") return "skip";
    return null;
  }
  const mdhd = findBox(moov, mdia.start + mdia.headerSize, mdia.end, "mdhd");
  if (!mdhd) return null;
  const mdhdBody = mdhd.start + mdhd.headerSize;
  const mdhdVersion = moov[mdhdBody] ?? 0;
  const timescale =
    mdhdVersion === 1
      ? mdhd.end - mdhdBody >= 24
        ? moov.readUInt32BE(mdhdBody + 20)
        : 0
      : mdhd.end - mdhdBody >= 16
        ? moov.readUInt32BE(mdhdBody + 12)
        : 0;

  const minf = findBox(moov, mdia.start + mdia.headerSize, mdia.end, "minf");
  if (!minf) return null;
  const stbl = findBox(moov, minf.start + minf.headerSize, minf.end, "stbl");
  if (!stbl) return null;
  const stsd = findBox(moov, stbl.start + stbl.headerSize, stbl.end, "stsd");
  if (!stsd || stsd.end - (stsd.start + stsd.headerSize) < 16) return null;
  const stsdBody = stsd.start + stsd.headerSize;
  if (moov.readUInt32BE(stsdBody + 4) !== 1) return null;
  const entry = readBoxHeader(moov, stsdBody + 8, stsd.end);
  if (!entry) return null;
  const entryBody = entry.start + entry.headerSize;

  if (handler === "vide") {
    if (entry.end - entryBody < 78) return null;
    const width = moov.readUInt16BE(entryBody + 24);
    const height = moov.readUInt16BE(entryBody + 26);
    const children = iterBoxes(moov, entryBody + 78, entry.end);
    const colrBox = children.find((b) => b.type === "colr");
    const colr = colrBox ? parseColr(moov, colrBox.start + colrBox.headerSize, colrBox.end) : {};
    let codecName: string | null = null;
    let config: VideoConfigInfo | null = null;
    let extradataSize = 0;

    if (entry.type === "avc1" || entry.type === "avc3") {
      const avcC = children.find((b) => b.type === "avcC");
      if (!avcC) return null;
      const data = moov.subarray(avcC.start + avcC.headerSize, avcC.end);
      extradataSize = data.length;
      codecName = "h264";
      config = parseAvcC(data);
    } else if (entry.type === "hvc1" || entry.type === "hev1") {
      const hvcC = children.find((b) => b.type === "hvcC");
      if (!hvcC) return null;
      const data = moov.subarray(hvcC.start + hvcC.headerSize, hvcC.end);
      extradataSize = data.length;
      codecName = "hevc";
      config = parseHvcC(data);
    } else if (entry.type === "av01") {
      const av1C = children.find((b) => b.type === "av1C");
      if (!av1C) return null;
      const data = moov.subarray(av1C.start + av1C.headerSize, av1C.end);
      extradataSize = data.length;
      codecName = "av1";
      config = parseAv1C(data);
    } else if (entry.type === "vp09") {
      const vpcC = children.find((b) => b.type === "vpcC");
      if (!vpcC) return null;
      const data = moov.subarray(vpcC.start + vpcC.headerSize, vpcC.end);
      extradataSize = data.length;
      codecName = "vp9";
      config = parseVpcC(data);
    } else {
      return null;
    }
    if (!codecName || !config) return null;
    const colorPrimaries = colr.colorPrimaries ?? config.colorPrimaries;
    const colorTransfer = colr.colorTransfer ?? config.colorTransfer;
    const colorSpace = colr.colorSpace ?? config.colorSpace;
    if (hdrTransfer(colorTransfer) !== null) return null;
    if (colorSpace === "bt709" && !colorPrimaries && !colorTransfer) return null;
    return {
      index,
      codec_name: codecName,
      codec_tag_string: entry.type,
      codec_type: "video",
      width,
      height,
      ...(config.pixFmt ? { pix_fmt: config.pixFmt } : {}),
      ...(colorPrimaries ? { color_primaries: colorPrimaries } : {}),
      ...(colorTransfer ? { color_transfer: colorTransfer } : {}),
      ...(colorSpace ? { color_space: colorSpace } : {}),
      ...(config.profile ? { profile: config.profile } : {}),
      ...(config.level !== undefined ? { level: config.level } : {}),
      ...(config.hasBFrames !== undefined ? { has_b_frames: config.hasBFrames } : {}),
      avg_frame_rate: parseFrameRate(moov, stbl.start + stbl.headerSize, stbl.end, timescale),
      extradata_size: extradataSize,
      disposition: { attached_pic: 0 },
    };
  }

  // Audio sample entry
  if (entry.end - entryBody < 28) return null;
  const entryChannels = moov.readUInt16BE(entryBody + 16);
  const version = moov.readUInt16BE(entryBody + 8);
  const childStart = entryBody + (version === 1 ? 44 : version === 2 ? 64 : 28);
  if (childStart > entry.end) return null;
  const children = iterBoxes(moov, childStart, entry.end);

  if (entry.type === "mp4a") {
    const esds = children.find((b) => b.type === "esds");
    if (!esds) return null;
    const parsed = parseEsds(moov, esds.start + esds.headerSize, esds.end);
    if (!parsed) return null;
    if (parsed.objectType === 0x40) {
      const cfg = parseAacConfig(parsed.config);
      if (!cfg) return null;
      const channels = cfg.channels ?? entryChannels;
      const layout = defaultChannelLayout(channels);
      return {
        index,
        codec_name: "aac",
        codec_tag_string: "mp4a",
        codec_type: "audio",
        channels,
        ...(layout ? { channel_layout: layout } : {}),
        ...(cfg.profile ? { profile: cfg.profile } : {}),
        avg_frame_rate: "0/0",
        extradata_size: parsed.config.length,
        disposition: { attached_pic: 0 },
      };
    }
    if (parsed.objectType === 0x69 || parsed.objectType === 0x6b) {
      const layout = defaultChannelLayout(entryChannels);
      return {
        index,
        codec_name: "mp3",
        codec_tag_string: "mp4a",
        codec_type: "audio",
        channels: entryChannels,
        ...(layout ? { channel_layout: layout } : {}),
        avg_frame_rate: "0/0",
        disposition: { attached_pic: 0 },
      };
    }
    return null;
  }
  if (entry.type === "Opus") {
    const dOps = children.find((b) => b.type === "dOps");
    const channels =
      dOps && dOps.end - (dOps.start + dOps.headerSize) >= 2
        ? (moov[dOps.start + dOps.headerSize + 1] ?? entryChannels)
        : entryChannels;
    const layout = defaultChannelLayout(channels);
    return {
      index,
      codec_name: "opus",
      codec_tag_string: "Opus",
      codec_type: "audio",
      channels,
      ...(layout ? { channel_layout: layout } : {}),
      avg_frame_rate: "0/0",
      disposition: { attached_pic: 0 },
    };
  }
  if (entry.type === "fLaC") {
    const dfLa = children.find((b) => b.type === "dfLa");
    const cfg = dfLa
      ? parseFlacStreamInfo(moov.subarray(dfLa.start + dfLa.headerSize + 8, dfLa.end))
      : null;
    const channels = cfg?.channels ?? entryChannels;
    const layout = defaultChannelLayout(channels);
    return {
      index,
      codec_name: "flac",
      codec_tag_string: "fLaC",
      codec_type: "audio",
      channels,
      ...(layout ? { channel_layout: layout } : {}),
      avg_frame_rate: "0/0",
      disposition: { attached_pic: 0 },
    };
  }
  return null;
}

export interface ProbedContainer {
  readonly format: { readonly format_name: string; readonly start_time: string };
  readonly streams: Stream[];
}

export async function probeMp4(
  file: MediaFile,
  signal: AbortSignal,
): Promise<ProbedContainer | null> {
  const reader = new MediaReader(file);
  if (reader.size < 24) return null;
  const head = await reader.readExact(0, 12, signal);
  if (!head) return null;
  const firstType = head.toString("ascii", 4, 8);
  if (firstType !== "ftyp" && firstType !== "moov" && firstType !== "free" && firstType !== "wide")
    return null;

  let pos = 0;
  let moovOffset = -1;
  let moovSize = 0;
  for (let i = 0; i < MAX_TOP_BOXES && pos + 8 <= reader.size; i++) {
    const header = await reader.readExact(pos, 8, signal);
    if (!header) return null;
    let size = header.readUInt32BE(0);
    const type = header.toString("ascii", 4, 8);
    if (size === 1) {
      const ext = await reader.readExact(pos + 8, 8, signal);
      if (!ext) return null;
      const big = ext.readBigUInt64BE(0);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      size = Number(big);
    } else if (size === 0) {
      size = reader.size - pos;
    }
    if (size < 8 || pos + size > reader.size) return null;
    if (type === "moov") {
      moovOffset = pos;
      moovSize = size;
      break;
    }
    pos += size;
  }
  if (moovOffset < 0 || moovSize < 16 || moovSize > MAX_MOOV_BYTES) return null;
  // A large non-faststart moov past mdat is not covered by the startup tail warm range;
  // defer to the bridge path so tail reads stay observable and cancel cleanly.
  if (moovOffset > 1024 * 1024 && moovSize > 128 * 1024) return null;
  const moov = await reader.readExact(moovOffset, moovSize, signal);
  if (!moov) return null;
  const root = readBoxHeader(moov, 0, moov.length);
  if (root?.type !== "moov") return null;

  const streams: Stream[] = [];
  let audioCount = 0;
  for (const child of iterBoxes(moov, root.start + root.headerSize, root.end)) {
    if (child.type === "mvex") return null; // Fragmented MP4: fall back to ffprobe
    if (child.type !== "trak") continue;
    const parsed = parseTrack(moov, child, streams.length);
    if (parsed === null) return null;
    if (parsed === "skip") continue;
    if (parsed.codec_type === "audio") audioCount++;
    streams.push(parsed);
  }
  if (streams.length === 0 || audioCount > 1) return null;
  return {
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", start_time: "0.000000" },
    streams,
  };
}
