import { Readable } from "node:stream";
import { parseOpusHead } from "./CodecConfig";
import {
  ID_BLOCK,
  ID_BLOCKGROUP,
  ID_CLUSTER,
  ID_CLUSTERTIMESTAMP,
  ID_SIMPLEBLOCK,
  type MatroskaFile,
  type MatroskaTrack,
  readEbmlHeader,
  readUint,
  readVintSize,
} from "./Matroska";

const VIDEO_TIMESCALE = 90000;
const INITIAL_FRAG_SECONDS = 0.25;
const STEADY_FRAG_SECONDS = 1.5;

export interface RemuxTrack {
  readonly id: number; // MP4 track_ID (1-based)
  readonly mkv: MatroskaTrack;
  readonly timescale: number;
  readonly isVideo: boolean;
}

interface RawPacket {
  readonly track: RemuxTrack;
  readonly ptsSeconds: number;
  readonly keyframe: boolean;
  readonly data: Buffer;
}

interface TimedSample {
  readonly dts: number; // in track timescale ticks (relative to base, before elst shift)
  readonly pts: number; // in track timescale ticks
  readonly duration: number;
  readonly keyframe: boolean;
  readonly data: Buffer;
}

function box(type: string, ...parts: readonly Buffer[]): Buffer {
  let payloadSize = 0;
  for (const part of parts) payloadSize += part.length;
  const out = Buffer.allocUnsafe(8 + payloadSize);
  out.writeUInt32BE(8 + payloadSize, 0);
  out.write(type, 4, 4, "ascii");
  let offset = 8;
  for (const part of parts) {
    part.copy(out, offset);
    offset += part.length;
  }
  return out;
}

function fullBox(
  type: string,
  version: number,
  flags: number,
  ...parts: readonly Buffer[]
): Buffer {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0);
  return box(type, header, ...parts);
}

function buildFtyp(): Buffer {
  const body = Buffer.alloc(24);
  body.write("isom", 0, 4, "ascii");
  body.writeUInt32BE(0x200, 4);
  body.write("isom", 8, 4, "ascii");
  body.write("iso5", 12, 4, "ascii");
  body.write("iso6", 16, 4, "ascii");
  body.write("mp41", 20, 4, "ascii");
  return box("ftyp", body);
}

function buildMvhd(nextTrackId: number): Buffer {
  const body = Buffer.alloc(96);
  body.writeUInt32BE(1000, 8); // timescale
  body.writeUInt32BE(0, 12); // duration (fragmented)
  body.writeUInt32BE(0x00010000, 16); // rate 1.0
  body.writeUInt16BE(0x0100, 20); // volume 1.0
  // Identity matrix
  body.writeUInt32BE(0x00010000, 32);
  body.writeUInt32BE(0x00010000, 48);
  body.writeUInt32BE(0x40000000, 64);
  body.writeUInt32BE(nextTrackId, 92);
  return fullBox("mvhd", 0, 0, body);
}

function buildTkhd(track: RemuxTrack): Buffer {
  const body = Buffer.alloc(80);
  body.writeUInt32BE(track.id, 8);
  body.writeUInt32BE(0, 16); // duration
  if (!track.isVideo) body.writeUInt16BE(0x0100, 32); // audio volume
  body.writeUInt32BE(0x00010000, 36);
  body.writeUInt32BE(0x00010000, 52);
  body.writeUInt32BE(0x40000000, 68);
  if (track.isVideo) {
    body.writeUInt16BE(track.mkv.width & 0xffff, 72);
    body.writeUInt16BE(track.mkv.height & 0xffff, 76);
  }
  return fullBox("tkhd", 0, 0x000003, body);
}

function buildElst(mediaTimeTicks: number): Buffer {
  const body = Buffer.alloc(24);
  body.writeUInt32BE(1, 0); // entry_count
  body.writeBigUInt64BE(0n, 4); // segment_duration = 0 (unbounded)
  body.writeBigInt64BE(BigInt(Math.round(mediaTimeTicks)), 12);
  body.writeInt16BE(1, 20); // media_rate_integer
  body.writeInt16BE(0, 22); // media_rate_fraction
  return box("edts", fullBox("elst", 1, 0, body));
}

function buildMdhd(timescale: number): Buffer {
  const body = Buffer.alloc(20);
  body.writeUInt32BE(timescale, 8);
  body.writeUInt32BE(0, 12); // duration
  body.writeUInt16BE(0x55c4, 16); // 'und'
  return fullBox("mdhd", 0, 0, body);
}

function buildHdlr(isVideo: boolean): Buffer {
  const name = Buffer.from(isVideo ? "VideoHandler\0" : "SoundHandler\0", "ascii");
  const body = Buffer.alloc(20 + name.length);
  body.write(isVideo ? "vide" : "soun", 4, 4, "ascii");
  name.copy(body, 20);
  return fullBox("hdlr", 0, 0, body);
}

function buildEsds(audioSpecificConfig: Buffer): Buffer {
  const cfgLen = audioSpecificConfig.length;
  const decCfgLen = 13 + 2 + cfgLen;
  const esDescLen = 3 + 2 + decCfgLen + 3;
  const body = Buffer.alloc(2 + esDescLen);
  let p = 0;
  body[p++] = 0x03; // ES_DescrTag
  body[p++] = esDescLen;
  body.writeUInt16BE(1, p); // ES_ID
  p += 2;
  body[p++] = 0x00; // flags
  body[p++] = 0x04; // DecoderConfigDescrTag
  body[p++] = decCfgLen;
  body[p++] = 0x40; // Audio ISO/IEC 14496-3 (AAC)
  body[p++] = 0x15; // streamType=5 (audio), upstream=0, reserved=1
  body.writeUIntBE(0, p, 3); // bufferSizeDB
  p += 3;
  body.writeUInt32BE(0, p); // maxBitrate
  p += 4;
  body.writeUInt32BE(0, p); // avgBitrate
  p += 4;
  body[p++] = 0x05; // DecSpecificInfoTag
  body[p++] = cfgLen;
  audioSpecificConfig.copy(body, p);
  p += cfgLen;
  body[p++] = 0x06; // SLConfigDescrTag
  body[p++] = 0x01;
  body[p++] = 0x02;
  return fullBox("esds", 0, 0, body);
}

function buildDOps(opusHead: Buffer): Buffer | null {
  const parsed = parseOpusHead(opusHead);
  if (!parsed) return null;
  const mappingFamily = opusHead[18] ?? 0;
  const extra = mappingFamily !== 0 ? opusHead.subarray(19) : Buffer.alloc(0);
  const body = Buffer.alloc(11 + extra.length);
  body[0] = 0; // version
  body[1] = opusHead[9] ?? 2; // OutputChannelCount
  body.writeUInt16BE(opusHead.readUInt16LE(10), 2); // PreSkip
  body.writeUInt32BE(opusHead.readUInt32LE(12), 4); // InputSampleRate
  body.writeInt16BE(opusHead.readInt16LE(16), 8); // OutputGain
  body[10] = mappingFamily;
  if (extra.length > 0) extra.copy(body, 11);
  return box("dOps", body);
}

function buildDfLa(flacPrivate: Buffer): Buffer | null {
  const payload =
    flacPrivate.length >= 42 && flacPrivate.toString("ascii", 0, 4) === "fLaC"
      ? flacPrivate.subarray(4)
      : flacPrivate;
  if (payload.length < 38) return null;
  return fullBox("dfLa", 0, 0, payload);
}

function buildColr(mkv: MatroskaTrack): Buffer | null {
  const { stream } = mkv;
  const tagSdr =
    stream.color_space === "bt709" && !stream.color_primaries && !stream.color_transfer;
  const primaries = mkv.colorPrimaries ?? (tagSdr ? 1 : undefined);
  const transfer = mkv.colorTransfer ?? (tagSdr ? 13 : undefined);
  const matrix = mkv.colorMatrix ?? (tagSdr ? 1 : undefined);
  if (primaries === undefined && transfer === undefined && matrix === undefined) return null;
  const body = Buffer.alloc(11);
  body.write("nclx", 0, 4, "ascii");
  body.writeUInt16BE(primaries ?? 2, 4);
  body.writeUInt16BE(transfer ?? 2, 6);
  body.writeUInt16BE(matrix ?? 2, 8);
  body[10] = mkv.colorRange === 2 ? 0x80 : 0x00;
  return box("colr", body);
}

function buildVisualSampleEntry(
  type: string,
  width: number,
  height: number,
  configBox: Buffer,
  colrBox: Buffer | null,
): Buffer {
  const body = Buffer.alloc(78);
  body.writeUInt16BE(1, 6); // data_reference_index
  body.writeUInt16BE(width, 24);
  body.writeUInt16BE(height, 26);
  body.writeUInt32BE(0x00480000, 28); // horizresolution 72 dpi
  body.writeUInt32BE(0x00480000, 32); // vertresolution 72 dpi
  body.writeUInt16BE(1, 40); // frame_count
  body.writeUInt16BE(0x0018, 74); // depth 24
  body.writeInt16BE(-1, 76); // pre_defined
  return colrBox ? box(type, body, configBox, colrBox) : box(type, body, configBox);
}

function buildAudioSampleEntry(
  type: string,
  channels: number,
  sampleRate: number,
  configBox: Buffer,
): Buffer {
  const body = Buffer.alloc(28);
  body.writeUInt16BE(1, 6); // data_reference_index
  body.writeUInt16BE(channels, 16);
  body.writeUInt16BE(16, 18); // sampleSize
  body.writeUInt16BE(Math.min(sampleRate, 65535), 24);
  return box(type, body, configBox);
}

function buildSampleEntry(track: RemuxTrack): Buffer | null {
  const { codecId, codecPrivate, width, height, channels, sampleRate } = track.mkv;
  if (!codecPrivate) return null;
  const colr = track.isVideo ? buildColr(track.mkv) : null;
  if (codecId === "V_MPEG4/ISO/AVC")
    return buildVisualSampleEntry("avc1", width, height, box("avcC", codecPrivate), colr);
  if (codecId === "V_MPEGH/ISO/HEVC")
    return buildVisualSampleEntry("hvc1", width, height, box("hvcC", codecPrivate), colr);
  if (codecId === "V_AV1")
    return buildVisualSampleEntry("av01", width, height, box("av1C", codecPrivate), colr);
  if (codecId === "V_VP9") {
    const vpcC =
      codecPrivate.length >= 12 && codecPrivate[0] === 1 && codecPrivate[1] === 0
        ? box("vpcC", codecPrivate)
        : fullBox("vpcC", 1, 0, codecPrivate);
    return buildVisualSampleEntry("vp09", width, height, vpcC, colr);
  }
  if (codecId === "A_AAC" || codecId.startsWith("A_AAC/"))
    return buildAudioSampleEntry("mp4a", channels, sampleRate, buildEsds(codecPrivate));
  if (codecId === "A_OPUS") {
    const dOps = buildDOps(codecPrivate);
    return dOps ? buildAudioSampleEntry("Opus", channels, 48000, dOps) : null;
  }
  if (codecId === "A_FLAC") {
    const dfLa = buildDfLa(codecPrivate);
    return dfLa ? buildAudioSampleEntry("fLaC", channels, sampleRate, dfLa) : null;
  }
  return null;
}

function buildStsd(entry: Buffer): Buffer {
  const count = Buffer.alloc(4);
  count.writeUInt32BE(1, 0);
  return fullBox("stsd", 0, 0, count, entry);
}

function emptyFullBox(type: string, extraZeroBytes = 4): Buffer {
  return fullBox(type, 0, 0, Buffer.alloc(extraZeroBytes));
}

function buildMoov(
  tracks: readonly RemuxTrack[],
  elstShiftTicks: ReadonlyMap<number, number>,
): Buffer | null {
  const traks: Buffer[] = [];
  const trexs: Buffer[] = [];
  for (const track of tracks) {
    const entry = buildSampleEntry(track);
    if (!entry) return null;
    const dinf = box(
      "dinf",
      fullBox("dref", 0, 0, Buffer.from([0, 0, 0, 1]), fullBox("url ", 0, 1)),
    );
    const stbl = box(
      "stbl",
      buildStsd(entry),
      emptyFullBox("stts", 4),
      emptyFullBox("stsc", 4),
      emptyFullBox("stsz", 8),
      emptyFullBox("stco", 4),
    );
    const mediaHeader = track.isVideo
      ? fullBox("vmhd", 0, 1, Buffer.alloc(8))
      : fullBox("smhd", 0, 0, Buffer.alloc(4));
    const minf = box("minf", mediaHeader, dinf, stbl);
    const mdia = box("mdia", buildMdhd(track.timescale), buildHdlr(track.isVideo), minf);
    const shift = elstShiftTicks.get(track.id) ?? 0;
    const trakParts = [buildTkhd(track)];
    if (shift > 0) trakParts.push(buildElst(shift));
    trakParts.push(mdia);
    traks.push(box("trak", ...trakParts));

    const trexBody = Buffer.alloc(20);
    trexBody.writeUInt32BE(track.id, 0);
    trexBody.writeUInt32BE(1, 4); // default_sample_description_index
    trexs.push(fullBox("trex", 0, 0, trexBody));
  }
  return box("moov", buildMvhd(tracks.length + 1), ...traks, box("mvex", ...trexs));
}

function buildFragment(
  sequenceNumber: number,
  groups: readonly {
    readonly track: RemuxTrack;
    readonly samples: readonly TimedSample[];
    readonly shiftTicks: number;
  }[],
): Buffer {
  const active = groups.filter((g) => g.samples.length > 0);
  if (active.length === 0) return Buffer.alloc(0);

  const mfhdBody = Buffer.alloc(4);
  mfhdBody.writeUInt32BE(sequenceNumber, 0);
  const mfhd = fullBox("mfhd", 0, 0, mfhdBody);

  // Build trafs with placeholder data_offset, then patch exact offsets relative to moof start.
  const trafBuffers: Buffer[] = [];
  const dataOffsetPositions: number[] = [];
  let totalDataSize = 0;

  for (const { track, samples, shiftTicks } of active) {
    const first = samples[0];
    if (!first) continue;
    const tfhdBody = Buffer.alloc(4);
    tfhdBody.writeUInt32BE(track.id, 0);
    const tfhd = fullBox("tfhd", 0, 0x020000, tfhdBody);

    const tfdtBody = Buffer.alloc(8);
    const baseDts = Math.max(0, Math.round(first.dts + shiftTicks));
    tfdtBody.writeBigUInt64BE(BigInt(baseDts), 0);
    const tfdt = fullBox("tfdt", 1, 0, tfdtBody);

    const isVideo = track.isVideo;
    const trunVersion = isVideo ? 1 : 0;
    const trunFlags = isVideo ? 0x000f01 : 0x000301;
    const entrySize = isVideo ? 16 : 8;
    const trunBody = Buffer.alloc(8 + samples.length * entrySize);
    trunBody.writeUInt32BE(samples.length, 0);
    trunBody.writeInt32BE(0, 4); // data_offset patched below
    let p = 8;
    for (const sample of samples) {
      trunBody.writeUInt32BE(Math.max(1, Math.round(sample.duration)), p);
      trunBody.writeUInt32BE(sample.data.length, p + 4);
      if (isVideo) {
        trunBody.writeUInt32BE(sample.keyframe ? 0x02000000 : 0x01010000, p + 8);
        trunBody.writeInt32BE(Math.round(sample.pts - sample.dts), p + 12);
      }
      p += entrySize;
      totalDataSize += sample.data.length;
    }
    const trun = fullBox("trun", trunVersion, trunFlags, trunBody);
    const traf = box("traf", tfhd, tfdt, trun);
    // Offset of data_offset field inside traf: 8 (traf hdr) + tfhd + tfdt + 12 (trun fullbox hdr) + 4 (sample_count)
    dataOffsetPositions.push(8 + tfhd.length + tfdt.length + 16);
    trafBuffers.push(traf);
  }

  const moof = box("moof", mfhd, ...trafBuffers);
  let trafStartInMoof = 8 + mfhd.length;
  let mdatDataOffset = moof.length + 8; // moof size + mdat header (8 bytes)

  for (let i = 0; i < active.length; i++) {
    const group = active[i];
    const traf = trafBuffers[i];
    const dataOffsetPos = dataOffsetPositions[i];
    if (!group || !traf || dataOffsetPos === undefined) continue;
    moof.writeInt32BE(mdatDataOffset, trafStartInMoof + dataOffsetPos);
    trafStartInMoof += traf.length;
    for (const s of group.samples) mdatDataOffset += s.data.length;
  }

  const out = Buffer.allocUnsafe(moof.length + 8 + totalDataSize);
  moof.copy(out, 0);
  out.writeUInt32BE(8 + totalDataSize, moof.length);
  out.write("mdat", moof.length + 4, 4, "ascii");
  let writePos = moof.length + 8;
  for (const { samples } of active) {
    for (const s of samples) {
      s.data.copy(out, writePos);
      writePos += s.data.length;
    }
  }
  return out;
}

function readSignedVint(buf: Uint8Array, offset: number): { value: number; length: number } | null {
  const raw = readVintSize(buf, offset);
  if (!raw || raw.unknown) return null;
  const bias = 2 ** (raw.length * 7 - 1) - 1;
  return { value: raw.value - bias, length: raw.length };
}

function unlaceFrames(buf: Buffer, offset: number, end: number, lacing: number): Buffer[] | null {
  if (lacing === 0) return [buf.subarray(offset, end)];
  if (offset >= end) return null;
  const frameCount = (buf[offset++] ?? 0) + 1;
  if (lacing === 2) {
    // Fixed-size lacing
    const remaining = end - offset;
    if (remaining % frameCount !== 0) return null;
    const size = remaining / frameCount;
    const frames: Buffer[] = [];
    for (let i = 0; i < frameCount; i++) {
      frames.push(buf.subarray(offset + i * size, offset + (i + 1) * size));
    }
    return frames;
  }
  const sizes: number[] = [];
  if (lacing === 1) {
    // Xiph lacing
    for (let i = 0; i < frameCount - 1; i++) {
      let size = 0;
      for (;;) {
        if (offset >= end) return null;
        const b = buf[offset++] ?? 0;
        size += b;
        if (b !== 255) break;
      }
      sizes.push(size);
    }
  } else if (lacing === 3) {
    // EBML lacing
    const first = readVintSize(buf, offset);
    if (!first || first.unknown) return null;
    offset += first.length;
    let prev = first.value;
    sizes.push(prev);
    for (let i = 1; i < frameCount - 1; i++) {
      const delta = readSignedVint(buf, offset);
      if (!delta) return null;
      offset += delta.length;
      prev += delta.value;
      if (prev < 0) return null;
      sizes.push(prev);
    }
  } else {
    return null;
  }
  const frames: Buffer[] = [];
  let pos = offset;
  for (const size of sizes) {
    if (pos + size > end) return null;
    frames.push(buf.subarray(pos, pos + size));
    pos += size;
  }
  if (pos > end) return null;
  frames.push(buf.subarray(pos, end));
  return frames;
}

class StreamBuffer {
  private chunks: Buffer[] = [];
  private offset = 0;
  private available = 0;
  private eof = false;

  constructor(private readonly iterator: AsyncGenerator<Buffer>) {}

  async ensure(bytes: number): Promise<boolean> {
    while (this.available < bytes && !this.eof) {
      const next = await this.iterator.next();
      if (next.done) {
        this.eof = true;
        break;
      }
      if (next.value.length > 0) {
        this.chunks.push(next.value);
        this.available += next.value.length;
      }
    }
    return this.available >= bytes;
  }

  peek(bytes: number): Buffer {
    const len = Math.min(bytes, this.available);
    if (len === 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (!first) return Buffer.alloc(0);
    if (first.length - this.offset >= len) return first.subarray(this.offset, this.offset + len);
    const out = Buffer.allocUnsafe(len);
    let copied = 0;
    let idx = 0;
    let off = this.offset;
    while (copied < len && idx < this.chunks.length) {
      const c = this.chunks[idx++];
      if (!c) break;
      const take = Math.min(len - copied, c.length - off);
      c.copy(out, copied, off, off + take);
      copied += take;
      off = 0;
    }
    return out;
  }

  consume(bytes: number): Buffer {
    const out = this.peek(bytes);
    this.skipSync(out.length);
    return out;
  }

  skipSync(bytes: number): void {
    let rem = Math.min(bytes, this.available);
    this.available -= rem;
    while (rem > 0 && this.chunks.length > 0) {
      const first = this.chunks[0];
      if (!first) break;
      const avail = first.length - this.offset;
      if (rem < avail) {
        this.offset += rem;
        return;
      }
      rem -= avail;
      this.chunks.shift();
      this.offset = 0;
    }
  }

  async skip(bytes: number): Promise<boolean> {
    let rem = bytes;
    while (rem > 0) {
      if (this.available > 0) {
        const take = Math.min(rem, this.available);
        this.skipSync(take);
        rem -= take;
        continue;
      }
      if (this.eof) return false;
      const next = await this.iterator.next();
      if (next.done) {
        this.eof = true;
        return false;
      }
      if (next.value.length > 0) {
        this.chunks.push(next.value);
        this.available += next.value.length;
      }
    }
    return true;
  }
}

async function* readMatroskaPackets(
  mkv: MatroskaFile,
  startOffset: number,
  tracksByNumber: ReadonlyMap<number, RemuxTrack>,
  signal: AbortSignal,
): AsyncGenerator<RawPacket> {
  const stream = new StreamBuffer(mkv.reader.stream(startOffset, mkv.segmentEnd, signal));
  const scaleSec = mkv.timestampScaleNs / 1e9;
  let clusterTime = 0;
  let inCluster = false;
  let clusterRemaining = -1; // -1 = unknown size

  const parseBlockBytes = (
    buf: Buffer,
    start: number,
    end: number,
    simple: boolean,
    explicitKeyframe: boolean,
  ): RawPacket[] => {
    const trackVint = readVintSize(buf, start);
    if (!trackVint || trackVint.unknown) return [];
    const headerEnd = start + trackVint.length + 3;
    if (headerEnd > end) return [];
    const track = tracksByNumber.get(trackVint.value);
    if (!track) return [];
    const relTime = buf.readInt16BE(start + trackVint.length);
    const flags = buf[start + trackVint.length + 2] ?? 0;
    const keyframe = simple ? (flags & 0x80) !== 0 : explicitKeyframe;
    const lacing = (flags >> 1) & 0x03;
    const frames = unlaceFrames(buf, headerEnd, end, lacing);
    if (!frames || frames.length === 0) return [];
    const basePts = (clusterTime + relTime) * scaleSec - track.mkv.codecDelayNs / 1e9;
    const stepSec =
      frames.length > 1 && track.mkv.defaultDurationNs > 0
        ? track.mkv.defaultDurationNs / 1e9
        : frames.length > 1 && !track.isVideo && track.mkv.codecId.startsWith("A_AAC")
          ? 1024 / track.timescale
          : 0;
    return frames.map((frame, i) => ({
      track,
      ptsSeconds: basePts + i * stepSec,
      keyframe: keyframe && i === 0,
      data: frame,
    }));
  };

  for (;;) {
    signal.throwIfAborted();
    if (inCluster && clusterRemaining === 0) inCluster = false;
    if (!(await stream.ensure(2))) break;
    await stream.ensure(12);
    const head = stream.peek(12);
    const el = readEbmlHeader(head, 0);
    if (!el) break;

    if (el.id === ID_CLUSTER) {
      stream.skipSync(el.headerLength);
      inCluster = true;
      clusterTime = 0;
      clusterRemaining = el.size;
      continue;
    }

    if (!inCluster) {
      if (el.size < 0) break;
      stream.skipSync(el.headerLength);
      if (!(await stream.skip(el.size))) break;
      continue;
    }

    // Top-level segment sibling terminates an unknown-size cluster.
    if (
      el.id === 0x1c53bb6b || // Cues
      el.id === 0x1254c367 || // Tags
      el.id === 0x1043a770 || // Chapters
      el.id === 0x1941a469 || // Attachments
      el.id === 0x114d9b74 // SeekHead
    ) {
      inCluster = false;
      if (el.size < 0) break;
      stream.skipSync(el.headerLength);
      if (!(await stream.skip(el.size))) break;
      continue;
    }

    if (el.size < 0) break;
    stream.skipSync(el.headerLength);
    if (clusterRemaining >= 0)
      clusterRemaining = Math.max(0, clusterRemaining - el.headerLength - el.size);

    if (el.id === ID_CLUSTERTIMESTAMP && el.size <= 8) {
      if (!(await stream.ensure(el.size))) break;
      const body = stream.consume(el.size);
      clusterTime = readUint(body, 0, el.size);
      continue;
    }

    if (el.id === ID_SIMPLEBLOCK && el.size <= 16 * 1024 * 1024) {
      if (!(await stream.ensure(el.size))) break;
      const body = stream.consume(el.size);
      for (const packet of parseBlockBytes(body, 0, body.length, true, false)) yield packet;
      continue;
    }

    if (el.id === ID_BLOCKGROUP && el.size <= 16 * 1024 * 1024) {
      if (!(await stream.ensure(el.size))) break;
      const body = stream.consume(el.size);
      let blockStart = -1;
      let blockEnd = -1;
      let hasReference = false;
      let p = 0;
      while (p < body.length) {
        const sub = readEbmlHeader(body, p);
        if (!sub || sub.size < 0) break;
        const bs = p + sub.headerLength;
        const be = bs + sub.size;
        if (be > body.length) break;
        if (sub.id === ID_BLOCK) {
          blockStart = bs;
          blockEnd = be;
        } else if (sub.id === 0xfb) {
          hasReference = true;
        }
        p = be;
      }
      if (blockStart >= 0) {
        for (const packet of parseBlockBytes(body, blockStart, blockEnd, false, !hasReference))
          yield packet;
      }
      continue;
    }

    if (!(await stream.skip(el.size))) break;
  }
}

export function canRemuxTrack(track: MatroskaTrack): boolean {
  if (track.encoded || !track.codecPrivate) return false;
  if (track.type === 1) {
    return (
      track.codecId === "V_MPEG4/ISO/AVC" ||
      track.codecId === "V_MPEGH/ISO/HEVC" ||
      track.codecId === "V_AV1" ||
      track.codecId === "V_VP9"
    );
  }
  if (track.type === 2) {
    return (
      track.codecId === "A_AAC" ||
      track.codecId.startsWith("A_AAC/") ||
      track.codecId === "A_OPUS" ||
      track.codecId === "A_FLAC"
    );
  }
  return false;
}

export interface RemuxPlan {
  readonly start: number; // media.offset in seconds (source clock)
  readonly keyframes: readonly number[];
  readonly open: () => Readable;
}

/**
 * Prepares an in-process Matroska -> fragmented MP4 remux stream starting at `position`.
 * Inspects the starting cluster's first frames to determine exact timeline offset and B-frame
 * reorder depth before returning, then streams fragments on demand with backpressure.
 */
export async function planMatroskaRemux(options: {
  readonly mkv: MatroskaFile;
  readonly video: MatroskaTrack | null;
  readonly audios: readonly MatroskaTrack[];
  readonly position: number;
  readonly signal: AbortSignal;
}): Promise<RemuxPlan | null> {
  const { mkv, video, audios, position, signal } = options;
  const selectedTracks: RemuxTrack[] = [];
  if (video) {
    if (!canRemuxTrack(video)) return null;
    selectedTracks.push({ id: 1, mkv: video, timescale: VIDEO_TIMESCALE, isVideo: true });
  }
  for (const audio of audios) {
    if (!canRemuxTrack(audio)) return null;
    const timescale = audio.codecId === "A_OPUS" ? 48000 : audio.sampleRate;
    if (timescale <= 0) return null;
    selectedTracks.push({
      id: selectedTracks.length + 1,
      mkv: audio,
      timescale,
      isVideo: false,
    });
  }
  if (selectedTracks.length === 0) return null;

  const tracksByNumber = new Map<number, RemuxTrack>();
  for (const t of selectedTracks) tracksByNumber.set(t.mkv.number, t);

  const origin = mkv.firstPacketOriginSeconds ?? 0;
  let startClusterOffset = mkv.firstClusterOffset;
  if (position > 0) {
    const cue = await mkv.findCue(position + origin, signal, video !== null);
    if (!cue) return null;
    const cueTimeSec = (cue.timeTicks * mkv.timestampScaleNs) / 1e9;
    // Match FFmpeg.ts seek bounds: require keyframe within 15s of target.
    if (position + origin - cueTimeSec > 15) return null;
    startClusterOffset = cue.clusterOffset;
  }

  const videoTrack = selectedTracks.find((t) => t.isVideo) ?? null;
  const nominalFrameSec =
    video && video.defaultDurationNs > 0 ? video.defaultDurationNs / 1e9 : 1 / 24;
  const declaredReorder = video?.stream.has_b_frames ?? 0;

  // Read just enough initial packets to observe the actual first keyframe, audio start, and
  // verify reorder depth before reporting `info.start` to the player.
  const sourceIter = readMatroskaPackets(mkv, startClusterOffset, tracksByNumber, signal);
  const preRead: RawPacket[] = [];
  let firstVideoKeyframe: RawPacket | null = null;
  let videoCount = 0;
  let firstAudioPts: number | null = null;
  const initialVideoTarget = videoTrack ? Math.max(declaredReorder + 2, 4) : 0;

  for (;;) {
    const next = await sourceIter.next();
    if (next.done) break;
    const pkt = next.value;
    if (pkt.track.isVideo) {
      if (!firstVideoKeyframe) {
        if (!pkt.keyframe) continue;
        firstVideoKeyframe = pkt;
      }
      preRead.push(pkt);
      videoCount++;
    } else {
      if (!videoTrack || firstVideoKeyframe || pkt.ptsSeconds >= position + origin - 0.5) {
        preRead.push(pkt);
        if (firstAudioPts === null || pkt.ptsSeconds < firstAudioPts)
          firstAudioPts = pkt.ptsSeconds;
      }
    }
    if (videoCount >= initialVideoTarget && (audios.length === 0 || firstAudioPts !== null)) break;
    if (!videoTrack && preRead.length >= 4) break;
    if (preRead.length >= 96) break;
  }

  if (videoTrack && !firstVideoKeyframe) {
    await sourceIter.return(undefined);
    return null;
  }

  // Measure actual reorder depth from observed initial video frames (handles SPS without VUI).
  const initialVideoPts = preRead.filter((p) => p.track.isVideo).map((p) => p.ptsSeconds);
  let reorderDepth = declaredReorder;
  for (let i = 0; i < initialVideoPts.length; i++) {
    const cur = initialVideoPts[i];
    if (cur === undefined) continue;
    let smallerAfter = 0;
    for (let j = i + 1; j < initialVideoPts.length; j++) {
      const later = initialVideoPts[j];
      if (later !== undefined && later < cur) smallerAfter++;
    }
    if (smallerAfter > reorderDepth) reorderDepth = smallerAfter;
  }
  reorderDepth = Math.min(reorderDepth, 8);

  const keyframePts = firstVideoKeyframe?.ptsSeconds ?? firstAudioPts ?? 0;
  // Determine baseSeconds (source time corresponding to media element t=0) and info.start.
  // Keep `start === keyframe` when there is no video reordering (AV1/VP9), using an edit list
  // for small audio priming offsets; use a decode lead for reordered video (H.264/HEVC).
  let baseSeconds: number;
  let start: number;
  if (position === 0) {
    baseSeconds = 0;
    start = 0;
  } else {
    const neededLead = reorderDepth > 0 ? Math.max(0.5, reorderDepth * nominalFrameSec + 0.05) : 0;
    if (keyframePts - neededLead <= origin) {
      baseSeconds = origin;
      start = 0;
    } else {
      baseSeconds = keyframePts - neededLead;
      start = baseSeconds - origin;
    }
  }

  // Discard any pre-read audio packets older than baseSeconds when seeking with decodeLead,
  // or keep them shifted via elst when starting near 0.
  const elstShiftTicks = new Map<number, number>();
  if (videoTrack) {
    const firstVideoDtsRel = keyframePts - reorderDepth * nominalFrameSec - baseSeconds;
    if (firstVideoDtsRel < 0)
      elstShiftTicks.set(videoTrack.id, Math.ceil(-firstVideoDtsRel * videoTrack.timescale));
  }
  for (const track of selectedTracks) {
    if (track.isVideo) continue;
    const trackAudio = preRead.find((p) => p.track === track);
    if (trackAudio) {
      const rel = trackAudio.ptsSeconds - baseSeconds;
      if (rel < 0) elstShiftTicks.set(track.id, Math.ceil(-rel * track.timescale));
    }
  }

  const moov = buildMoov(selectedTracks, elstShiftTicks);
  if (!moov) {
    await sourceIter.return(undefined);
    return null;
  }
  const initSegment = Buffer.concat([buildFtyp(), moov]);
  // Keep a sparse window of random access points on the media element's clock.
  const keyframes: number[] = [];

  let opened = false;
  const open = () => {
    signal.throwIfAborted();
    if (opened) throw new Error("Remux stream already opened");
    opened = true;

    return Readable.from(
      (async function* () {
        try {
          // Track per-track pending queues and DTS assignment state.
          const vPending: RawPacket[] = [];
          const vSortedPts: number[] = [];
          const vReleasedSorted: number[] = [];
          let vEmitted = 0;
          let vFirstSortedPts = 0;
          const vSamples: TimedSample[] = [];
          let lastVDts = 0;
          const vFrameTicks = Math.max(1, Math.round(nominalFrameSec * VIDEO_TIMESCALE));

          const aPending = new Map<number, RawPacket[]>();
          const aSamples = new Map<number, TimedSample[]>();
          const aLastDts = new Map<number, number>();
          for (const t of selectedTracks) {
            if (!t.isVideo) {
              aPending.set(t.id, []);
              aSamples.set(t.id, []);
            }
          }

          const insertSorted = (arr: number[], value: number) => {
            let lo = 0;
            let hi = arr.length;
            while (lo < hi) {
              const mid = (lo + hi) >> 1;
              if ((arr[mid] ?? value) <= value) lo = mid + 1;
              else hi = mid;
            }
            arr.splice(lo, 0, value);
          };

          const flushVideoReady = (drainAll: boolean) => {
            if (!videoTrack) return;
            const keep = drainAll ? 0 : Math.max(1, reorderDepth);
            while (vPending.length > keep) {
              const pkt = vPending.shift();
              const minPts = vSortedPts.shift();
              if (!pkt || minPts === undefined) break;
              if (vEmitted === 0) vFirstSortedPts = minPts;
              vReleasedSorted.push(minPts);
              let dtsSec: number;
              if (vEmitted < reorderDepth) {
                dtsSec = vFirstSortedPts - (reorderDepth - vEmitted) * nominalFrameSec;
              } else {
                dtsSec = vReleasedSorted.shift() ?? minPts;
              }
              const ptsTicks = Math.round((pkt.ptsSeconds - baseSeconds) * VIDEO_TIMESCALE);
              if (pkt.keyframe) {
                const time = ptsTicks / VIDEO_TIMESCALE;
                if (time >= (keyframes.at(-1) ?? -1) + 1) {
                  keyframes.push(time);
                  if (keyframes.length > 128) keyframes.shift();
                }
              }
              let dtsTicks = Math.round((dtsSec - baseSeconds) * VIDEO_TIMESCALE);
              if (vEmitted > 0 && dtsTicks <= lastVDts) dtsTicks = lastVDts + 1;
              const prev = vSamples.at(-1);
              if (prev) (prev as { duration: number }).duration = Math.max(1, dtsTicks - prev.dts);
              lastVDts = dtsTicks;
              vEmitted++;
              vSamples.push({
                dts: dtsTicks,
                pts: ptsTicks,
                duration: vFrameTicks,
                keyframe: pkt.keyframe,
                data: pkt.data,
              });
            }
          };

          const flushAudioReady = (drainAll: boolean) => {
            for (const track of selectedTracks) {
              if (track.isVideo) continue;
              const pending = aPending.get(track.id);
              const out = aSamples.get(track.id);
              if (!pending || !out) continue;
              const keep = drainAll ? 0 : 1;
              const defaultDur =
                track.mkv.defaultDurationNs > 0
                  ? Math.round((track.mkv.defaultDurationNs * track.timescale) / 1e9)
                  : track.mkv.codecId === "A_OPUS"
                    ? 960
                    : 1024;
              while (pending.length > keep) {
                const pkt = pending.shift();
                if (!pkt) break;
                const next = pending[0];
                let dts = Math.round((pkt.ptsSeconds - baseSeconds) * track.timescale);
                const prevDts = aLastDts.get(track.id);
                if (prevDts !== undefined && dts <= prevDts) dts = prevDts + 1;
                const dur = next
                  ? Math.max(1, Math.round((next.ptsSeconds - baseSeconds) * track.timescale) - dts)
                  : defaultDur;
                aLastDts.set(track.id, dts);
                out.push({ dts, pts: dts, duration: dur, keyframe: true, data: pkt.data });
              }
            }
          };

          let seq = 1;
          let initEmitted = false;
          let fragStartPts = firstVideoKeyframe?.ptsSeconds ?? firstAudioPts ?? 0;
          const targetPts = position > 0 ? position + origin : 0;

          const emitFragment = (drainAll: boolean): Buffer | null => {
            flushVideoReady(drainAll);
            flushAudioReady(drainAll);
            const groups = selectedTracks.map((track) => ({
              track,
              samples: track.isVideo
                ? vSamples.splice(0)
                : (aSamples.get(track.id)?.splice(0) ?? []),
              shiftTicks: elstShiftTicks.get(track.id) ?? 0,
            }));
            const frag = buildFragment(seq, groups);
            if (frag.length === 0) return null;
            seq++;
            if (!initEmitted) {
              initEmitted = true;
              return Buffer.concat([initSegment, frag]);
            }
            return frag;
          };

          const pushPacket = (pkt: RawPacket) => {
            if (pkt.track.isVideo) {
              vPending.push(pkt);
              insertSorted(vSortedPts, pkt.ptsSeconds);
            } else {
              // Drop audio packets that would precede the timeline origin when not using elst.
              if (
                (elstShiftTicks.get(pkt.track.id) ?? 0) === 0 &&
                pkt.ptsSeconds < baseSeconds - 0.001
              )
                return;
              aPending.get(pkt.track.id)?.push(pkt);
            }
          };

          const shouldFlush = (pkt: RawPacket): boolean => {
            const fragSpan = pkt.ptsSeconds - fragStartPts;
            if (!initEmitted) {
              // Ensure emitted samples (after holding back `reorderDepth` frames) cover past
              // `targetPts` so the element reaches HAVE_FUTURE_DATA on the very first fragment.
              const leadSec = (reorderDepth + 3) * nominalFrameSec;
              const pastTarget = pkt.ptsSeconds >= targetPts + leadSec;
              const firstTrack = selectedTracks[0];
              const enoughFrames = videoTrack
                ? vPending.length >= reorderDepth + 3
                : (firstTrack ? (aPending.get(firstTrack.id)?.length ?? 0) : 0) >= 4;
              return pastTarget && enoughFrames && fragSpan >= INITIAL_FRAG_SECONDS;
            }
            if (seq === 2 && fragSpan >= 0.5) return true;
            // MSE appends in order. Waiting for a keyframe can queue tens of extra seconds.
            return (!videoTrack || pkt.track.isVideo) && fragSpan >= STEADY_FRAG_SECONDS;
          };

          for (const pkt of preRead) pushPacket(pkt);

          // Check if preRead already satisfied initial flush.
          const lastPre = preRead.at(-1);
          if (lastPre && shouldFlush(lastPre)) {
            const chunk = emitFragment(false);
            if (chunk) {
              fragStartPts = lastPre.ptsSeconds;
              yield chunk;
            }
          }

          for await (const pkt of sourceIter) {
            signal.throwIfAborted();
            if (shouldFlush(pkt)) {
              const chunk = emitFragment(false);
              if (chunk) {
                fragStartPts = pkt.ptsSeconds;
                yield chunk;
              }
            }
            pushPacket(pkt);
          }

          const finalChunk = emitFragment(true);
          if (finalChunk) yield finalChunk;
        } finally {
          await sourceIter.return(undefined);
        }
      })(),
      { objectMode: false },
    );
  };

  return { start, keyframes, open };
}
