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
import type { MatroskaFile } from "./Matroska";
import type { MediaElement } from "./MediaElement";

const mib = 1024 * 1024;
const seconds = (value: string) =>
  value
    .replace(",", ".")
    .split(":")
    .reduce((n, part) => n * 60 + Number(part), 0);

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
  private position = 0;
  private earliest = 0;
  private resume: (() => void) | undefined;
  private restart: ((position: number) => void) | undefined;

  constructor(
    private readonly ffmpeg: string,
    private readonly input: string[],
    private readonly streams: Stream[],
    private readonly matroska: MatroskaFile | null,
  ) {}

  close() {
    this.abort?.abort();
    this.resume?.();
    this.restart = undefined;
    this.resume = undefined;
  }

  setPosition(position: number) {
    if (position < this.earliest || position > this.position + PLAYBACK_AHEAD_SECONDS) {
      this.restart?.(position);
      return;
    }
    this.position = position;
    this.earliest = Math.max(this.earliest, position - SUBTITLE_HISTORY_SECONDS);
    this.resume?.();
  }

  select(index: number | undefined, position: number, offset: number, element: MediaElement) {
    this.close();
    element.cue(null);
    const track = this.streams.find((s) => s.codec_type === "subtitle" && s.index === index);
    if (!track) return;
    this.position = position;
    this.earliest = Math.max(offset, position - SUBTITLE_HISTORY_SECONDS);
    this.restart = (at) => this.select(index, at, offset, element);
    this.abort = new AbortController();
    void this.read(track, offset, element, this.abort.signal).catch(ignoreFailure);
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
        if (s.codec_type !== "attachment" || !/\.(ttf|otf|ttc|otc)$/iu.test(s.tags?.filename ?? ""))
          continue;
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
        while (cue.start + offset > this.position + PLAYBACK_AHEAD_SECONDS) {
          await new Promise<void>((resume) => {
            this.resume = resume;
          });
          signal.throwIfAborted();
          this.resume = undefined;
        }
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
