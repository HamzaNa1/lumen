import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { ignoreFailure } from "@lumen/client";
import {
  type SubtitleCue as Cue,
  PLAYBACK_AHEAD_SECONDS,
  SUBTITLE_HISTORY_SECONDS,
} from "../shared/playback";
import type { Stream } from "./CodecConfig";
import { assDialogueFontNames, assHeaderFontNames, readAttachmentFontNames } from "./FontNames";
import {
  ID_BLOCK,
  ID_BLOCKDURATION,
  ID_BLOCKGROUP,
  ID_CLUSTER,
  ID_CLUSTERTIMESTAMP,
  ID_SIMPLEBLOCK,
  type MatroskaAttachment,
  type MatroskaFile,
  type MatroskaTrack,
  readEbmlHeader,
  readUint,
  readVintSize,
} from "./Matroska";
import type { MediaElement } from "./MediaElement";

const mib = 1024 * 1024;
const FONT_EXT = /\.(ttf|otf|ttc|otc)$/iu;
const MAX_FONT_BUDGET = 16 * mib;
const MAX_FALLBACK_FONT_BYTES = 2 * mib;
// Stay behind the remuxer's buffered window so text subtitles never launch a second upstream fetch.
const MATROSKA_SUBTITLE_AHEAD_SECONDS = 20;

const seconds = (value: string) =>
  value
    .replace(",", ".")
    .split(":")
    .reduce((n, part) => n * 60 + Number(part), 0);

function formatAssTime(totalSeconds: number): string {
  const cs = Math.max(0, Math.round(totalSeconds * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(c).padStart(2, "0")}`;
}

function normalizeAssHeader(raw: string): string {
  let header = raw.replaceAll("\r", "");
  if (!header.endsWith("\n")) header += "\n";
  if (!/^\[events\]/imu.test(header)) {
    header +=
      "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n";
  }
  return header;
}

function isMatroskaTextCodec(codecId: string): boolean {
  return (
    codecId === "S_TEXT/ASS" ||
    codecId === "S_TEXT/SSA" ||
    codecId === "S_TEXT/UTF8" ||
    codecId === "S_TEXT/WEBVTT"
  );
}

interface IndexedFont {
  readonly attachment: MatroskaAttachment;
  readonly names: ReadonlySet<string> | null;
}

async function* captions(
  stream: Readable,
  offset: number,
  ass: boolean,
  sizes: number[],
  earliest: number,
): AsyncGenerator<Cue> {
  const fonts = sizes.map((size) => new Uint8Array(size));
  let index = 0,
    filled = 0;
  let header: string | null = ass ? "" : null;
  const decoder = new StringDecoder("utf8");
  const separator = ass ? "\n" : "\n\n";
  let block = "";
  let dropping = false;
  for await (let bytes of stream) {
    // Attachment bytes precede the script on the same pipe.
    while (bytes.length) {
      const font = fonts[index];
      if (!font) break;
      const count = Math.min(font.length - filled, bytes.length);
      font.set(bytes.subarray(0, count), filled);
      filled += count;
      bytes = bytes.subarray(count);
      if (filled === font.length) {
        index++;
        filled = 0;
      }
    }
    if (!bytes.length) continue;
    const parts = (block + decoder.write(bytes).replaceAll("\r", "")).split(separator);
    block = parts.pop() ?? "";
    for (const cue of parts) {
      if (dropping || cue.length > mib) {
        dropping = false;
        continue;
      }
      if (ass && !cue.startsWith("Dialogue:")) {
        if (header !== null && header.length + cue.length < mib) header += `${cue}\n`;
        continue;
      }
      const [, times, ...lines] = cue.split("\n");
      const [from, to] = ass ? cue.split(",", 3).slice(1) : (times?.split(" --> ") ?? []);
      if (!from || !to) continue;
      const start = Math.max(0, seconds(from) - offset),
        end = seconds(to) - offset;
      if (
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        end > start &&
        end + offset > earliest
      ) {
        yield {
          kind: "cue",
          start,
          end,
          text: ass ? cue : lines.join("\n"),
          ...(header === null ? {} : { ass: { header, offset, fonts } }),
        };
        header = null;
      }
    }
    if (block.length > mib || dropping) {
      dropping = true;
      block = block.endsWith("\n") ? "\n" : "";
    }
  }
}

// The tee muxer writes a framecrc line (PTS in milliseconds, packet size) then that PNG.
// Transparent frames clear the plane, including when a bitmap has no explicit duration.
async function* bitmaps(stream: Readable, offset: number): AsyncGenerator<Cue> {
  let pending = Buffer.alloc(0);
  let size = 0,
    start = 0;
  for await (const chunk of stream) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length) {
      if (!size) {
        const newline = pending.indexOf(10);
        if (newline < 0) {
          if (pending.length > 4096) return;
          break;
        }
        const line = pending.toString("ascii", 0, newline);
        pending = pending.subarray(newline + 1);
        if (line.startsWith("#")) continue;
        const fields = line.split(",");
        start = Number(fields[2]) / 1000;
        size = Number(fields[4]);
        if (!Number.isFinite(start) || !Number.isInteger(size) || size <= 0 || size > 8 * mib)
          return;
      }
      if (pending.length < size) break;
      yield {
        kind: "cue",
        text: "",
        start: Math.max(0, start - offset),
        end: Number.MAX_SAFE_INTEGER,
        bitmap: new Uint8Array(pending.subarray(0, size)),
      };
      pending = pending.subarray(size);
      size = 0;
    }
  }
}

export class SubtitleReader {
  private abort: AbortController | null = null;
  private fontAbort: AbortController | null = null;
  private position = 0;
  private earliest = 0;
  private aheadSeconds = PLAYBACK_AHEAD_SECONDS;
  private resume: (() => void) | undefined;
  private restart: ((position: number) => void) | undefined;
  private indexedFonts: Promise<readonly IndexedFont[]> | null = null;

  constructor(
    private readonly ffmpeg: string,
    private readonly input: string[],
    private readonly streams: Stream[],
    private readonly matroska: MatroskaFile | null,
  ) {}

  private cancelRead() {
    this.abort?.abort();
    this.resume?.();
    this.restart = undefined;
    this.resume = undefined;
  }

  close() {
    this.cancelRead();
    this.fontAbort?.abort();
    this.fontAbort = null;
    this.indexedFonts = null;
  }

  setPosition(position: number) {
    if (position < this.earliest || position > this.position + this.aheadSeconds) {
      this.restart?.(position);
      return;
    }
    this.position = position;
    this.earliest = Math.max(this.earliest, position - SUBTITLE_HISTORY_SECONDS);
    this.resume?.();
  }

  select(index: number | undefined, position: number, offset: number, element: MediaElement) {
    this.cancelRead();
    element.cue(null);
    const track = this.streams.find((s) => s.codec_type === "subtitle" && s.index === index);
    if (!track) return;
    this.position = position;
    this.earliest = Math.max(offset, position - SUBTITLE_HISTORY_SECONDS);
    this.restart = (at) => this.select(index, at, offset, element);
    this.abort = new AbortController();
    const mkv = this.matroska;
    const mkvTrack = mkv?.tracks.find((candidate) => candidate.streamIndex === track.index);
    const canReadNative =
      mkv !== null &&
      mkvTrack !== undefined &&
      !mkvTrack.encoded &&
      isMatroskaTextCodec(mkvTrack.codecId) &&
      (mkvTrack.codecId !== "S_TEXT/ASS" && mkvTrack.codecId !== "S_TEXT/SSA"
        ? true
        : mkvTrack.codecPrivate !== null) &&
      (mkv.hasCues || position <= PLAYBACK_AHEAD_SECONDS);
    if (canReadNative && mkv && mkvTrack) {
      this.aheadSeconds = MATROSKA_SUBTITLE_AHEAD_SECONDS;
      void this.readMatroska(mkv, mkvTrack, offset, element, this.abort.signal).catch(
        ignoreFailure,
      );
      return;
    }
    this.aheadSeconds = PLAYBACK_AHEAD_SECONDS;
    void this.read(track, offset, element, this.abort.signal).catch(ignoreFailure);
  }

  private async waitAhead(timeSeconds: number, signal: AbortSignal): Promise<void> {
    while (timeSeconds > this.position + this.aheadSeconds) {
      await new Promise<void>((resume) => {
        this.resume = resume;
      });
      signal.throwIfAborted();
      this.resume = undefined;
    }
  }

  private loadFontIndex(mkv: MatroskaFile): Promise<readonly IndexedFont[]> {
    if (this.indexedFonts) return this.indexedFonts;
    const fontAttachments = mkv.attachments
      .filter((att) => FONT_EXT.test(att.filename) && att.dataSize > 0)
      .slice(0, 64);
    if (!this.fontAbort) this.fontAbort = new AbortController();
    const fontSignal = this.fontAbort.signal;
    const loading = (async (): Promise<readonly IndexedFont[]> => {
      const entries: IndexedFont[] = [];
      for (const attachment of fontAttachments) {
        fontSignal.throwIfAborted();
        const names = await readAttachmentFontNames(mkv.reader, attachment, fontSignal).catch(
          () => null,
        );
        entries.push({ attachment, names });
      }
      return entries;
    })();
    this.indexedFonts = loading;
    loading.catch(() => {
      if (this.indexedFonts === loading) this.indexedFonts = null;
    });
    return loading;
  }

  private async startClusterOffset(
    mkv: MatroskaFile,
    track: MatroskaTrack,
    signal: AbortSignal,
  ): Promise<number> {
    if (this.earliest <= 0) return mkv.firstClusterOffset;
    const origin = mkv.firstPacketOriginSeconds ?? 0;
    const scale = mkv.timestampScaleNs / 1e9;
    const earliest = this.earliest + origin;
    const position = this.position + origin;
    const cues = await mkv.loadCues(signal).catch(() => []);
    let clusterOffset = Infinity;
    for (const cue of cues) {
      const start = cue.timeTicks * scale;
      if (start > position) break;
      if (!cue.timedTracks) continue;
      for (const entry of cue.timedTracks) {
        if (entry.track !== track.number || start + entry.durationTicks * scale <= earliest)
          continue;
        clusterOffset = Math.min(clusterOffset, entry.clusterOffset);
      }
    }
    if (clusterOffset !== Infinity) return clusterOffset;
    const fallback = Math.max(0, this.position - PLAYBACK_AHEAD_SECONDS);
    if (fallback <= 0) return mkv.firstClusterOffset;
    const cue = await mkv.findCue(fallback + origin, signal).catch(() => null);
    return cue ? cue.clusterOffset : mkv.firstClusterOffset;
  }

  /**
   * Streams text subtitles straight from Matroska clusters, skipping video/audio block payloads
   * by byte offset and loading only font attachments referenced by the active ASS script.
   */
  private async readMatroska(
    mkv: MatroskaFile,
    track: MatroskaTrack,
    offset: number,
    element: MediaElement,
    signal: AbortSignal,
  ) {
    const ass = track.codecId === "S_TEXT/ASS" || track.codecId === "S_TEXT/SSA";
    const headerText =
      ass && track.codecPrivate ? normalizeAssHeader(track.codecPrivate.toString("utf8")) : null;
    const origin = mkv.firstPacketOriginSeconds ?? 0;
    const scaleSec = mkv.timestampScaleNs / 1e9;
    const defaultDurSec = track.defaultDurationNs > 0 ? track.defaultDurationNs / 1e9 : 0;

    const loadedAttachments = new Set<number>();
    let fontBudgetRemaining = MAX_FONT_BUDGET;
    let fontIndex: readonly IndexedFont[] = [];
    const loadMatchingFonts = async (wanted: Iterable<string>): Promise<Uint8Array[]> => {
      if (!ass || fontIndex.length === 0) return [];
      const wantedSet = wanted instanceof Set ? wanted : new Set(wanted);
      if (wantedSet.size === 0) return [];
      const loaded: Uint8Array[] = [];
      for (const entry of fontIndex) {
        if (loadedAttachments.has(entry.attachment.streamIndex)) continue;
        const size = entry.attachment.dataSize;
        if (size <= 0 || size > fontBudgetRemaining) continue;
        let matches = false;
        if (entry.names === null) {
          matches = size <= MAX_FALLBACK_FONT_BYTES;
        } else {
          for (const req of wantedSet) {
            if (entry.names.has(req)) {
              matches = true;
              break;
            }
          }
        }
        if (!matches) continue;
        loadedAttachments.add(entry.attachment.streamIndex);
        const bytes = await mkv.reader.readExact(entry.attachment.dataOffset, size, signal);
        if (bytes) {
          fontBudgetRemaining -= bytes.length;
          loaded.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        }
      }
      return loaded;
    };

    let initialFonts: Uint8Array[] = [];
    if (ass && headerText !== null) {
      fontIndex = await this.loadFontIndex(mkv);
      signal.throwIfAborted();
      const needed = assHeaderFontNames(headerText);
      // Include any small attachment whose font name table could not be parsed.
      if (fontIndex.some((e) => e.names === null)) needed.add("");
      initialFonts = await loadMatchingFonts(needed);
      signal.throwIfAborted();
    }

    let pos = await this.startClusterOffset(mkv, track, signal);
    signal.throwIfAborted();

    let headerPending: string | null = headerText;
    let retained: { end: number; bytes: number }[] = [];
    let retainedBytes = 0;
    let pruned = this.earliest;

    const emitCue = async (startAbs: number, endAbs: number, payload: Buffer): Promise<void> => {
      if (payload.length === 0 || payload.length > mib) return;
      const start = Math.max(0, startAbs - offset);
      const end = endAbs - offset;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
      if (end + offset <= this.earliest) return;

      let text: string;
      let extraFonts: Uint8Array[] = [];
      if (ass) {
        const raw = payload.toString("utf8").replaceAll("\r", "").replace(/\n+$/u, "");
        const comma1 = raw.indexOf(",");
        if (comma1 < 0) return;
        const comma2 = raw.indexOf(",", comma1 + 1);
        if (comma2 < 0) return;
        const layer = raw.slice(comma1 + 1, comma2);
        const rest = raw.slice(comma2 + 1);
        text = `Dialogue: ${layer},${formatAssTime(startAbs)},${formatAssTime(endAbs)},${rest}`;
        const inlineFonts = assDialogueFontNames(text);
        if (inlineFonts.length > 0) extraFonts = await loadMatchingFonts(inlineFonts);
      } else {
        text = payload.toString("utf8").replaceAll("\r", "").replace(/\n+$/u, "");
        if (!text) return;
      }

      await this.waitAhead(start + offset, signal);

      if (this.earliest > pruned) {
        pruned = this.earliest;
        retained = retained.filter((event) => {
          if (event.end > pruned) return true;
          retainedBytes -= event.bytes;
          return false;
        });
      }
      const size = text.length * 2;
      if (retained.length >= 8192 || retainedBytes + size > 16 * mib) return;
      retainedBytes += size;
      retained.push({ end: end + offset, bytes: size });

      if (headerPending !== null) {
        const fonts = extraFonts.length > 0 ? [...initialFonts, ...extraFonts] : initialFonts;
        element.cue({
          kind: "cue",
          start,
          end,
          text,
          ass: { header: headerPending, offset, fonts },
        });
        headerPending = null;
        initialFonts = [];
      } else {
        element.cue({
          kind: "cue",
          start,
          end,
          text,
          ...(extraFonts.length > 0 ? { fonts: extraFonts } : {}),
        });
      }
    };

    let inCluster = false;
    let clusterTime = 0;
    let clusterEnd = mkv.segmentEnd;

    while (pos < mkv.segmentEnd) {
      signal.throwIfAborted();
      if (inCluster && pos >= clusterEnd) inCluster = false;
      const head = await mkv.reader.read(pos, 16, signal);
      const el = readEbmlHeader(head, 0);
      if (!el) break;

      if (el.id === ID_CLUSTER) {
        const bodyStart = pos + el.headerLength;
        inCluster = true;
        clusterTime = 0;
        clusterEnd = el.size < 0 ? mkv.segmentEnd : Math.min(mkv.segmentEnd, bodyStart + el.size);
        pos = bodyStart;
        continue;
      }

      if (!inCluster) {
        if (el.size < 0) break;
        pos += el.headerLength + el.size;
        continue;
      }

      if (
        el.id === 0x1c53bb6b || // Cues
        el.id === 0x1254c367 || // Tags
        el.id === 0x1043a770 || // Chapters
        el.id === 0x1941a469 || // Attachments
        el.id === 0x114d9b74 // SeekHead
      ) {
        inCluster = false;
        if (el.size < 0) break;
        pos += el.headerLength + el.size;
        continue;
      }

      if (el.size < 0) break;
      const bodyStart = pos + el.headerLength;
      const bodyEnd = Math.min(mkv.segmentEnd, bodyStart + el.size);

      if (el.id === ID_CLUSTERTIMESTAMP && el.size <= 8) {
        const body = await mkv.reader.readExact(bodyStart, el.size, signal);
        if (!body) break;
        clusterTime = readUint(body, 0, el.size);
        await this.waitAhead(clusterTime * scaleSec - origin, signal);
        pos = bodyEnd;
        continue;
      }

      if (el.id === ID_SIMPLEBLOCK && el.size <= mib + 32) {
        const prefix = await mkv.reader.read(bodyStart, 16, signal);
        const trackVint = readVintSize(prefix, 0);
        if (trackVint && !trackVint.unknown && trackVint.value === track.number) {
          const headerLen = trackVint.length + 3;
          if (headerLen < el.size && defaultDurSec > 0) {
            const relTime = prefix.readInt16BE(trackVint.length);
            const flags = prefix[trackVint.length + 2] ?? 0;
            if (((flags >> 1) & 0x03) === 0) {
              const payload = await mkv.reader.readExact(
                bodyStart + headerLen,
                el.size - headerLen,
                signal,
              );
              if (payload) {
                const startAbs = (clusterTime + relTime) * scaleSec - origin;
                await emitCue(startAbs, startAbs + defaultDurSec, payload);
              }
            }
          }
        }
        pos = bodyEnd;
        continue;
      }

      if (el.id === ID_BLOCKGROUP && el.size <= mib + 256) {
        let blockOffset = -1;
        let blockLength = 0;
        let blockTrack = -1;
        let blockRelTime = 0;
        let blockHeaderLen = 0;
        let blockLacing = 0;
        let durationTicks = -1;
        let subPos = bodyStart;
        while (subPos < bodyEnd) {
          const subHead = await mkv.reader.read(subPos, 16, signal);
          const sub = readEbmlHeader(subHead, 0);
          if (!sub || sub.size < 0) break;
          const bs = subPos + sub.headerLength;
          const be = bs + sub.size;
          if (be > bodyEnd) break;
          if (sub.id === ID_BLOCK) {
            const prefix = await mkv.reader.read(bs, 16, signal);
            const trackVint = readVintSize(prefix, 0);
            if (!trackVint || trackVint.unknown || trackVint.value !== track.number) {
              blockTrack = -1;
              break;
            }
            blockTrack = trackVint.value;
            blockHeaderLen = trackVint.length + 3;
            if (blockHeaderLen <= sub.size && blockHeaderLen <= prefix.length) {
              blockRelTime = prefix.readInt16BE(trackVint.length);
              blockLacing = ((prefix[trackVint.length + 2] ?? 0) >> 1) & 0x03;
              blockOffset = bs + blockHeaderLen;
              blockLength = sub.size - blockHeaderLen;
            }
          } else if (sub.id === ID_BLOCKDURATION && sub.size <= 8) {
            const durBuf = await mkv.reader.readExact(bs, sub.size, signal);
            if (durBuf) durationTicks = readUint(durBuf, 0, sub.size);
          }
          subPos = be;
        }
        if (
          blockTrack === track.number &&
          blockOffset >= 0 &&
          blockLength > 0 &&
          blockLacing === 0
        ) {
          const durSec = durationTicks > 0 ? durationTicks * scaleSec : defaultDurSec;
          if (durSec > 0) {
            const payload = await mkv.reader.readExact(blockOffset, blockLength, signal);
            if (payload) {
              const startAbs = (clusterTime + blockRelTime) * scaleSec - origin;
              await emitCue(startAbs, startAbs + durSec, payload);
            }
          }
        }
        pos = bodyEnd;
        continue;
      }

      pos = bodyEnd;
    }
  }

  private async readFrom(index: number, signal: AbortSignal) {
    const fallback = Math.max(0, this.position - PLAYBACK_AHEAD_SECONDS);
    const mkv = this.matroska;
    if (!mkv || !this.earliest) return fallback;
    const track = mkv.tracks.find((track) => track.streamIndex === index);
    if (!track) return fallback;
    const origin = mkv.firstPacketOriginSeconds ?? 0;
    const scale = mkv.timestampScaleNs / 1e9;
    const earliest = this.earliest + origin;
    const position = this.position + origin;
    // A sign can start well before the usual lookback and overlap several lines of dialogue.
    const cues = await mkv.loadCues(signal).catch(() => []);
    let from = earliest;
    let clusterOffset = Infinity;
    for (const cue of cues) {
      const start = cue.timeTicks * scale;
      if (start > position) break;
      if (!cue.timedTracks) continue;
      for (const entry of cue.timedTracks) {
        if (entry.track !== track.number || start + entry.durationTicks * scale <= earliest)
          continue;
        from = Math.min(from, start);
        clusterOffset = Math.min(clusterOffset, entry.clusterOffset);
      }
    }
    if (clusterOffset === Infinity) return fallback;
    // FFmpeg seeks by video keyframe. The subtitle packet can precede the video at the same time.
    const keyframe = cues.findLast(
      (cue) => cue.hasVideo && cue.timeTicks * scale <= from && cue.clusterOffset <= clusterOffset,
    );
    return Math.max(0, (keyframe ? keyframe.timeTicks * scale : from) - origin);
  }

  private async read(track: Stream, offset: number, element: MediaElement, signal: AbortSignal) {
    const ass = track.codec_name === "ass" || track.codec_name === "ssa";
    const bitmap = ["hdmv_pgs_subtitle", "dvd_subtitle", "dvb_subtitle", "xsub"].includes(
      track.codec_name,
    );
    const args = ["-nostdin", "-v", "quiet", "-copyts", "-start_at_zero", "-threads", "2"];
    // Keep the original timestamps and read across keyframes for already active cues.
    const from = await this.readFrom(track.index, signal);
    signal.throwIfAborted();
    if (from > 0) args.push("-ss", String(from), "-noaccurate_seek");
    const sizes: number[] = [];
    if (ass) {
      let remaining = 16 * mib;
      for (const s of this.streams) {
        if (s.codec_type !== "attachment" || !FONT_EXT.test(s.tags?.filename ?? "")) continue;
        const size = s.extradata_size ?? 0;
        if (size <= 0 || size > remaining || sizes.length >= 64) continue;
        remaining -= size;
        sizes.push(size);
        args.push(`-dump_attachment:${s.index}`, "pipe:1");
      }
    }
    if (bitmap) args.push("-max_pixels", "16777216");
    args.push(...this.input);
    if (bitmap) {
      args.push(
        "-filter_complex",
        `[0:${track.index}]format=rgba[plane]`,
        "-map",
        "[plane]",
        "-fps_mode",
        "passthrough",
        "-enc_time_base",
        "1:1000",
        "-c:v",
        "png",
        "-threads",
        "2",
        "-f",
        "tee",
        "[f=framecrc:flush_packets=1]pipe:1|[f=image2pipe:flush_packets=1]pipe:1",
      );
    } else {
      args.push("-map", `0:${track.index}`, "-flush_packets", "1");
      if (ass || track.codec_name === "subrip") args.push("-c:s", "copy");
      args.push(...(ass ? ["-f", "ass", "-ignore_readorder", "1"] : ["-f", "srt"]), "pipe:1");
    }
    const child = spawn(this.ffmpeg, args, {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      signal,
      killSignal: "SIGKILL",
    });
    child.on("error", ignoreFailure);
    try {
      const cues = bitmap
        ? bitmaps(child.stdout, offset)
        : captions(child.stdout, offset, ass, sizes, this.earliest);
      // Bound both the number of renderer events and their payload, even for overlapping signs.
      let retained: { end: number; bytes: number }[] = [];
      let bytes = 0,
        pruned = this.earliest;
      for await (const cue of cues) {
        signal.throwIfAborted();
        await this.waitAhead(cue.start + offset, signal);
        const last = retained.at(-1);
        if (bitmap && last) last.end = cue.start + offset;
        if (this.earliest > pruned) {
          pruned = this.earliest;
          retained = retained.filter((event) => {
            if (event.end > pruned) return true;
            bytes -= event.bytes;
            return false;
          });
        }
        const size = cue.bitmap?.length ?? cue.text.length * 2;
        if (retained.length >= 8192 || bytes + size > 16 * mib) continue;
        bytes += size;
        retained.push({ end: cue.end + offset, bytes: size });
        element.cue(cue);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }
}
