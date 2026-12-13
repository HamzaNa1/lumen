import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { type DecodeRequest, prepareSource } from "../../apps/desktop/src/main/player/FFmpeg";
import { analyzeAudioTransition } from "./support/audio-transition";
import { expect, repository, test } from "./support/server";

const audioHash = (input: Buffer, copy: boolean) =>
  execFileSync(
    "ffmpeg",
    [
      ...["-v", "error", "-i", "pipe:0", "-map", "0:a"],
      ...["-c:a", copy ? "copy" : "pcm_s24le", "-f", "hash", "pipe:1"],
    ],
    { input, encoding: "utf8" },
  );

for (const codec of ["eac3", "ac3", "dca", "opus", "flac"] as const)
  test(`the built-in player decodes 5.1 ${codec} with every channel intact and downmixes on request`, async ({
    playwright: _playwright,
  }, testInfo) => {
    const fixtures = JSON.parse(
      await readFile(join(repository, "tests/fixtures/surround-audio.json"), "utf8"),
    );
    const copy = codec === "opus" || codec === "flac";
    const fixture = copy ? "eac3" : codec;
    const path = join(repository, `tests/fixtures/surround-${fixture}.mkv`);
    const source = await readFile(path);
    expect(createHash("sha256").update(source).digest("hex")).toBe(fixtures[fixture]);
    const clip = copy
      ? execFileSync(
          "ffmpeg",
          [
            ...["-v", "error", "-i", path, "-map", "0:v", "-map", "0:a", "-t", "4"],
            ...["-c:v", "copy", "-channel_layout", "5.1"],
            ...["-c:a", codec === "opus" ? "libopus" : "flac", "-f", "matroska", "pipe:1"],
          ],
          { maxBuffer: 8 * 1024 * 1024 },
        )
      : source;
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-length": clip.length }).end(clip);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    try {
      for (const stereo of [false, true]) {
        const input: DecodeRequest = {
          directory: null,
          url: `http://127.0.0.1:${address.port}/file`,
          position: 0,
          audio: 1,
          subtitle: null,
          stereo,
          force: false,
        };
        const controller = new AbortController();
        try {
          const decoder = await prepareSource(input, controller.signal);
          if (!decoder.open) throw new Error("Surround audio needs decoding");
          const media = await buffer(decoder.open(() => {}));
          const params = execFileSync(
            "ffprobe",
            [
              "-v",
              "error",
              "-count_packets",
              "-select_streams",
              "a",
              "-show_entries",
              "stream=channels,sample_rate",
              "-of",
              "json",
              "pipe:0",
            ],
            { input: media, encoding: "utf8" },
          );
          expect(JSON.parse(params).streams).toEqual([
            { channels: stereo ? 2 : 6, sample_rate: "48000" },
          ]);
          if (stereo) continue;
          // Compare compressed packets on remux, or all six decoded channels at 24-bit precision.
          expect(audioHash(media, copy)).toBe(audioHash(clip, copy));
          const pcm = execFileSync(
            "ffmpeg",
            ["-v", "error", "-i", "pipe:0", "-map", "0:a", "-f", "f32le", "pipe:1"],
            { input: media, maxBuffer: 40 * 1024 * 1024 },
          );
          const second = 48000 * 6 * 4;
          const measurements = analyzeAudioTransition(pcm, second, second * 2);
          await testInfo.attach("audio measurements", {
            body: JSON.stringify(measurements),
            contentType: "application/json",
          });
        } finally {
          controller.abort();
        }
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
