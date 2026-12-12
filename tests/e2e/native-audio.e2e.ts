import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import type { DecodeRequest } from "../../apps/desktop/src/decoder/worker";
import { analyzeAudioTransition } from "./support/audio-transition";
import { expect, repository, test } from "./support/server";

for (const codec of ["eac3", "ac3", "dca"] as const)
  test(`the built-in player decodes 5.1 ${codec} with every channel intact and downmixes on request`, async ({
    playwright: _playwright,
  }, testInfo) => {
    const fixtures = JSON.parse(
      await readFile(join(repository, "tests/fixtures/surround-audio.json"), "utf8"),
    );
    const clip = await readFile(join(repository, `tests/fixtures/surround-${codec}.mkv`));
    expect(createHash("sha256").update(clip).digest("hex")).toBe(fixtures[codec]);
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
        const player = spawn("bun", [join(repository, "apps/desktop/src/decoder/worker.ts")]);
        const closed = once(player, "close");
        const chunks: Buffer[] = [];
        player.stdout.on("data", (chunk) => chunks.push(chunk));
        player.stdin.write(`${JSON.stringify(input)}\n`);
        player.stderr.once("data", () => player.stdin.write("play\n"));
        try {
          expect((await closed)[0]).toBe(0);
          const media = Buffer.concat(chunks);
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
          player.stdin.end();
        }
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
