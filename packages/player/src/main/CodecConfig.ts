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

export interface VideoConfigInfo {
  profile?: string | undefined;
  level?: number | undefined;
  pixFmt?: string | undefined;
  colorPrimaries?: string | undefined;
  colorTransfer?: string | undefined;
  colorSpace?: string | undefined;
  hasBFrames?: number | undefined;
}

export interface AudioConfigInfo {
  profile?: string | undefined;
  sampleRate?: number | undefined;
  channels?: number | undefined;
  channelLayout?: string | undefined;
  preSkip?: number | undefined;
}

export function isoColourPrimaries(code: number | undefined): string | undefined {
  switch (code) {
    case 1:
      return "bt709";
    case 4:
      return "bt470m";
    case 5:
      return "bt470bg";
    case 6:
      return "smpte170m";
    case 7:
      return "smpte240m";
    case 9:
      return "bt2020";
    case 11:
      return "smpte428";
    case 12:
      return "smpte431";
    default:
      return undefined;
  }
}

export function isoColourTransfer(code: number | undefined): string | undefined {
  switch (code) {
    case 1:
      return "bt709";
    case 4:
      return "gamma22";
    case 5:
      return "gamma28";
    case 6:
      return "smpte170m";
    case 7:
      return "smpte240m";
    case 8:
      return "linear";
    case 13:
      return "iec61966-2-1";
    case 14:
      return "bt2020-10";
    case 15:
      return "bt2020-12";
    case 16:
      return "smpte2084";
    case 18:
      return "arib-std-b67";
    default:
      return undefined;
  }
}

export function isoColourMatrix(code: number | undefined): string | undefined {
  switch (code) {
    case 1:
      return "bt709";
    case 4:
      return "fcc";
    case 5:
      return "bt470bg";
    case 6:
      return "smpte170m";
    case 7:
      return "smpte240m";
    case 9:
      return "bt2020nc";
    case 10:
      return "bt2020c";
    default:
      return undefined;
  }
}

export function defaultChannelLayout(channels: number | undefined): string | undefined {
  switch (channels) {
    case 1:
      return "mono";
    case 2:
      return "stereo";
    case 6:
      return "5.1";
    case 8:
      return "7.1";
    default:
      return undefined;
  }
}

class BitReader {
  private bit = 0;

  constructor(private readonly data: Uint8Array) {}

  get remaining(): number {
    return this.data.length * 8 - this.bit;
  }

  readBits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      if (this.bit >= this.data.length * 8) return -1;
      const byte = this.data[this.bit >> 3] ?? 0;
      value = (value << 1) | ((byte >> (7 - (this.bit & 7))) & 1);
      this.bit++;
    }
    return value;
  }

  readUe(): number {
    let zeros = 0;
    while (this.readBits(1) === 0) {
      zeros++;
      if (zeros > 31) return -1;
    }
    if (zeros === 0) return 0;
    const suffix = this.readBits(zeros);
    if (suffix < 0) return -1;
    return (1 << zeros) - 1 + suffix;
  }

  readSe(): number {
    const value = this.readUe();
    if (value < 0) return 0;
    return (value & 1) === 1 ? (value + 1) >> 1 : -(value >> 1);
  }
}

function stripEmulationPrevention(nalu: Uint8Array): Uint8Array {
  const out = new Uint8Array(nalu.length);
  let len = 0;
  let zeros = 0;
  for (let i = 0; i < nalu.length; i++) {
    const b = nalu[i] ?? 0;
    if (zeros === 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out[len++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, len);
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

function parseH264Sps(spsNalu: Uint8Array): Partial<VideoConfigInfo> {
  if (spsNalu.length < 4) return {};
  const rbsp = stripEmulationPrevention(spsNalu.subarray(1));
  const r = new BitReader(rbsp);
  const profileIdc = r.readBits(8);
  const constraint = r.readBits(8);
  const levelIdc = r.readBits(8);
  if (r.readUe() < 0) return {};

  let chromaFormatIdc = 1;
  let bitDepthLuma = 8;
  let bitDepthChroma = 8;
  if (HIGH_PROFILES.has(profileIdc)) {
    chromaFormatIdc = r.readUe();
    if (chromaFormatIdc < 0) return {};
    if (chromaFormatIdc === 3) r.readBits(1);
    const lumaMinus8 = r.readUe();
    const chromaMinus8 = r.readUe();
    if (lumaMinus8 < 0 || chromaMinus8 < 0) return {};
    bitDepthLuma = 8 + lumaMinus8;
    bitDepthChroma = 8 + chromaMinus8;
    r.readBits(1); // qpprime_y_zero_transform_bypass_flag
    if (r.readBits(1) === 1) {
      const count = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < count; i++) {
        if (r.readBits(1) === 1) {
          const size = i < 6 ? 16 : 64;
          let last = 8;
          let next = 8;
          for (let j = 0; j < size; j++) {
            if (next !== 0) next = (last + r.readSe() + 256) % 256;
            last = next === 0 ? last : next;
          }
        }
      }
    }
  }

  let pixFmt: string | undefined;
  if (chromaFormatIdc === 1 && bitDepthLuma === 8 && bitDepthChroma === 8) pixFmt = "yuv420p";
  else if (chromaFormatIdc === 1 && bitDepthLuma === 10 && bitDepthChroma === 10)
    pixFmt = "yuv420p10le";

  let profile: string | undefined;
  if (profileIdc === 66) profile = constraint & 0x40 ? "Constrained Baseline" : "Baseline";
  else if (profileIdc === 77) profile = "Main";
  else if (profileIdc === 100) profile = "High";
  else if (profileIdc === 110) profile = "High 10";

  if (r.readUe() < 0) return { profile, level: levelIdc, pixFmt }; // log2_max_frame_num_minus4
  const picOrderCntType = r.readUe();
  if (picOrderCntType === 0) {
    r.readUe();
  } else if (picOrderCntType === 1) {
    r.readBits(1);
    r.readSe();
    r.readSe();
    const numRef = r.readUe();
    for (let i = 0; i < numRef && r.remaining > 0; i++) r.readSe();
  }
  r.readUe(); // max_num_ref_frames
  r.readBits(1); // gaps_in_frame_num_value_allowed_flag
  r.readUe(); // pic_width_in_mbs_minus1
  r.readUe(); // pic_height_in_map_units_minus1
  const frameMbsOnly = r.readBits(1);
  if (frameMbsOnly === 0) r.readBits(1);
  r.readBits(1); // direct_8x8_inference_flag
  if (r.readBits(1) === 1) {
    r.readUe();
    r.readUe();
    r.readUe();
    r.readUe();
  }

  let colorPrimaries: string | undefined;
  let colorTransfer: string | undefined;
  let colorSpace: string | undefined;
  let fullRange = false;
  let hasBFrames: number | undefined = profileIdc === 66 ? 0 : undefined;

  if (r.readBits(1) === 1) {
    if (r.readBits(1) === 1) {
      const aspectRatioIdc = r.readBits(8);
      if (aspectRatioIdc === 255) r.readBits(32);
    }
    if (r.readBits(1) === 1) r.readBits(1);
    if (r.readBits(1) === 1) {
      r.readBits(3); // video_format
      fullRange = r.readBits(1) === 1;
      if (r.readBits(1) === 1) {
        colorPrimaries = isoColourPrimaries(r.readBits(8));
        colorTransfer = isoColourTransfer(r.readBits(8));
        colorSpace = isoColourMatrix(r.readBits(8));
      }
    }
    if (r.readBits(1) === 1) {
      r.readUe();
      r.readUe();
    }
    if (r.readBits(1) === 1) {
      r.readBits(32);
      r.readBits(32);
      r.readBits(1);
    }
    const skipHrd = () => {
      const cpbCnt = r.readUe();
      if (cpbCnt < 0 || cpbCnt > 32) return false;
      r.readBits(8);
      for (let i = 0; i <= cpbCnt; i++) {
        r.readUe();
        r.readUe();
        r.readBits(1);
      }
      r.readBits(20);
      return true;
    };
    const nalHrd = r.readBits(1) === 1;
    if (nalHrd && !skipHrd()) return { profile, level: levelIdc, pixFmt };
    const vclHrd = r.readBits(1) === 1;
    if (vclHrd && !skipHrd()) return { profile, level: levelIdc, pixFmt };
    if (nalHrd || vclHrd) r.readBits(1);
    r.readBits(1); // pic_struct_present_flag
    if (r.readBits(1) === 1) {
      r.readBits(1);
      r.readUe();
      r.readUe();
      r.readUe();
      r.readUe();
      const maxReorder = r.readUe();
      if (maxReorder >= 0) hasBFrames = maxReorder;
    }
  }
  if (fullRange && pixFmt === "yuv420p") pixFmt = "yuvj420p";

  return {
    ...(profile ? { profile } : {}),
    level: levelIdc,
    ...(pixFmt ? { pixFmt } : {}),
    ...(colorPrimaries ? { colorPrimaries } : {}),
    ...(colorTransfer ? { colorTransfer } : {}),
    ...(colorSpace ? { colorSpace } : {}),
    ...(hasBFrames !== undefined ? { hasBFrames } : {}),
  };
}

export function parseAvcC(data: Buffer): VideoConfigInfo | null {
  if (data.length < 7 || data[0] !== 1) return null;
  const numSps = (data[5] ?? 0) & 0x1f;
  if (numSps < 1 || data.length < 8) return null;
  const spsLen = data.readUInt16BE(6);
  if (spsLen < 4 || 8 + spsLen > data.length) return null;
  const info = parseH264Sps(data.subarray(8, 8 + spsLen));
  if (!info.profile || !info.pixFmt) return null;
  return info;
}

export function parseHvcC(data: Buffer): VideoConfigInfo | null {
  if (data.length < 23 || data[0] !== 1) return null;
  const profileIdc = (data[1] ?? 0) & 0x1f;
  const levelIdc = data[12] ?? 0;
  const chromaFormat = (data[16] ?? 0) & 0x03;
  const bitDepthLuma = ((data[17] ?? 0) & 0x07) + 8;
  const bitDepthChroma = ((data[18] ?? 0) & 0x07) + 8;
  let profile: string | undefined;
  if (profileIdc === 1) profile = "Main";
  else if (profileIdc === 2) profile = "Main 10";
  let pixFmt: string | undefined;
  if (chromaFormat === 1 && bitDepthLuma === 8 && bitDepthChroma === 8) pixFmt = "yuv420p";
  else if (chromaFormat === 1 && bitDepthLuma === 10 && bitDepthChroma === 10)
    pixFmt = "yuv420p10le";
  if (!profile || !pixFmt) return null;
  return { profile, level: levelIdc, pixFmt };
}

export function parseAv1C(data: Buffer): VideoConfigInfo | null {
  if (data.length < 4 || ((data[0] ?? 0) & 0x80) !== 0x80) return null;
  const b1 = data[1] ?? 0;
  const b2 = data[2] ?? 0;
  const seqProfile = (b1 >> 5) & 0x07;
  const seqLevelIdx0 = b1 & 0x1f;
  const highBitdepth = (b2 >> 6) & 1;
  const twelveBit = (b2 >> 5) & 1;
  const monochrome = (b2 >> 4) & 1;
  const subsamplingX = (b2 >> 3) & 1;
  const subsamplingY = (b2 >> 2) & 1;
  if (seqProfile !== 0 || monochrome || twelveBit || !subsamplingX || !subsamplingY) return null;
  return {
    profile: "Main",
    level: seqLevelIdx0,
    pixFmt: highBitdepth ? "yuv420p10le" : "yuv420p",
    hasBFrames: 0,
  };
}

export function parseVpcC(data: Buffer): VideoConfigInfo | null {
  // Supports both raw Matroska vpcC (no FullBox header, 8 bytes) and MP4 FullBox vpcC (12 bytes).
  const offset = data.length >= 12 && data[0] === 1 && data[1] === 0 ? 4 : 0;
  if (data.length < offset + 6) return null;
  const profileId = data[offset] ?? 0;
  const level = data[offset + 1] ?? 10;
  const bitDepth = (data[offset + 2] ?? 0) >> 4;
  const chroma = ((data[offset + 2] ?? 0) >> 1) & 0x07;
  if (chroma > 1) return null;
  if (profileId !== 0 && profileId !== 2) return null;
  const pixFmt = bitDepth === 10 ? "yuv420p10le" : bitDepth === 8 ? "yuv420p" : undefined;
  if (!pixFmt) return null;
  return {
    profile: `Profile ${profileId}`,
    level,
    pixFmt,
    colorPrimaries: isoColourPrimaries(data[offset + 3]),
    colorTransfer: isoColourTransfer(data[offset + 4]),
    colorSpace: isoColourMatrix(data[offset + 5]),
    hasBFrames: 0,
  };
}

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

export function parseAacConfig(data: Buffer): AudioConfigInfo | null {
  if (data.length < 2) return null;
  const b0 = data[0] ?? 0;
  const b1 = data[1] ?? 0;
  const objectType = b0 >> 3;
  const freqIndex = ((b0 & 0x07) << 1) | (b1 >> 7);
  let sampleRate: number | undefined;
  let channelConfig: number;
  if (freqIndex === 15) {
    if (data.length < 5) return null;
    sampleRate =
      ((b1 & 0x7f) << 17) | ((data[2] ?? 0) << 9) | ((data[3] ?? 0) << 1) | ((data[4] ?? 0) >> 7);
    channelConfig = ((data[4] ?? 0) >> 3) & 0x0f;
  } else {
    sampleRate = AAC_SAMPLE_RATES[freqIndex];
    channelConfig = (b1 >> 3) & 0x0f;
  }
  const channels = channelConfig === 7 ? 8 : channelConfig > 0 ? channelConfig : undefined;
  const profile =
    objectType === 2
      ? "LC"
      : objectType === 5
        ? "HE-AAC"
        : objectType === 29
          ? "HE-AACv2"
          : undefined;
  return {
    ...(profile ? { profile } : {}),
    ...(sampleRate ? { sampleRate } : {}),
    ...(channels ? { channels, channelLayout: defaultChannelLayout(channels) } : {}),
  };
}

export function parseOpusHead(data: Buffer): AudioConfigInfo | null {
  if (data.length < 19 || data.toString("ascii", 0, 8) !== "OpusHead") return null;
  const channels = data[9] ?? 0;
  const preSkip = data.readUInt16LE(10);
  return {
    sampleRate: 48000,
    channels,
    channelLayout: defaultChannelLayout(channels),
    preSkip,
  };
}

export function parseFlacStreamInfo(data: Buffer): AudioConfigInfo | null {
  const offset = data.length >= 42 && data.toString("ascii", 0, 4) === "fLaC" ? 8 : 0;
  if (data.length < offset + 34) return null;
  const b10 = data[offset + 10] ?? 0;
  const b11 = data[offset + 11] ?? 0;
  const b12 = data[offset + 12] ?? 0;
  const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
  const channels = ((b12 >> 1) & 0x07) + 1;
  return {
    sampleRate,
    channels,
    channelLayout: defaultChannelLayout(channels),
  };
}
