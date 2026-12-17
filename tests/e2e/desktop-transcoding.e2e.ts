import { execFileSync, spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ElectronApplication } from "@playwright/test";
import { onlyBasicRenderDriver } from "../../packages/player/src/main/VideoAcceleration";
import { connectWatchAudio } from "../../packages/player/src/preload/watchAudio";
import { analyzeAudioTransition } from "./support/audio-transition";
import { connectDesktop, desktopPlayerPage, expect, test } from "./support/desktop";
import { encode } from "./support/encode";
import { mediaWire } from "./support/media-wire";
import { latch, NetworkProxy } from "./support/proxy";
import { repository } from "./support/server";

// Reject the hardware attempt too, before FFmpeg opens the intercepted H.264 output.
const encodeAttempts = async (desktop: ElectronApplication) => {
  if (process.platform !== "win32") return process.platform === "darwin" ? 2 : 1;
  const gpu = await desktop.evaluate(({ app }) => app.getGPUInfo("basic"));
  return onlyBasicRenderDriver(gpu) ? 1 : 2;
};

// Reject the specified number of outputs at the real media element.
// Keep routing active while Chromium starts the fallback request. Removing the last
// route during that handoff can abort it before the bridge receives it.
const rejectDecodes = (page: import("@playwright/test").Page, count = 1) => {
  let rejected = 0;
  return page.route("**/file", (route) => {
    if (rejected >= count) return route.fallback();
    rejected++;
    return route.fulfill({ contentType: "video/mp4", body: "invalid" });
  });
};

// Replacing a live MediaSource mid-append can fail the fragment reader as a network error
// before Chromium reports the invalid MP4. Both short fixtures fit in the playback buffer.
async function interruptDecode(page: import("@playwright/test").Page) {
  const video = page.locator("video");
  await expect
    .poll(() =>
      video.evaluate(
        (v: HTMLVideoElement) =>
          !v.paused &&
          v.currentTime > 0 &&
          v.buffered.length > 0 &&
          v.buffered.end(v.buffered.length - 1) === v.duration,
      ),
    )
    .toBe(true);
  await video.evaluate((v: HTMLVideoElement) => {
    v.src = URL.createObjectURL(new Blob(["invalid"], { type: "video/mp4" }));
  });
}

async function captureFragments(page: import("@playwright/test").Page) {
  let media = Buffer.alloc(0);
  await page.route(
    "**/file",
    async (route) => {
      const response = await route.fetch();
      media = Buffer.from(await response.body());
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  return () => media;
}

test.use({ mediaFaults: true });

test("the desktop plays 10-bit AV1 and Opus from Matroska without re-encoding", async ({
  server,
  admin,
  desktop,
}) => {
  const library = await server.library(admin.accessToken, "movies", [], {
    "Film.mkv": "av1-opus.mkv",
  });
  await server.api("/me/track-preferences", {
    token: admin.accessToken,
    method: "PATCH",
    body: { subtitleLanguage: "en" },
  });
  const { page } = desktop;
  await connectDesktop(page, server);
  const [film] = await server.items(admin.accessToken, library.id);
  if (!film) throw new Error("Missing movie");
  await page.getByRole("link", { name: "movies", exact: true }).click();
  // The active subtitle starts before the video keyframe.
  for (const [start, keyframe] of [
    [0, 0],
    [8.35, 8],
  ] as const) {
    const captured = await captureFragments(page);
    if (start === 0) {
      await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
      await expect
        .poll(() => page.evaluate(() => window.lumen.player.state()))
        .toMatchObject({ paused: false });
    } else
      await page.evaluate(({ id, start }) => window.lumen.player.start(id, start), {
        id: film.id,
        start,
      });
    await page.evaluate(async () => {
      const state = await window.lumen.player.state();
      if (!state) throw new Error("Missing playback");
      await window.lumen.player.pause(state.sessionId, true);
    });
    await expect
      .poll(() =>
        page.evaluate(
          async (minimum) => {
            const state = await window.lumen.player.state();
            const video = document.querySelector("video");
            if (!state?.paused || !video?.paused || video.seeking || video.currentTime < minimum)
              return -1;
            return state.positionSeconds - video.currentTime;
          },
          start - keyframe - 0.001,
        ),
      )
      .toBeCloseTo(keyframe, 3);
    if (start > 0)
      await expect(page.locator(".player-subtitles")).toHaveText("Look by the window.");
    const probe = execFileSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_name,pix_fmt", "-of", "json", "pipe:0"],
      { input: captured(), encoding: "utf8" },
    );
    const info = await page.evaluate(async () => {
      const state = await window.lumen.player.state();
      if (!state) throw new Error("Missing playback");
      return window.lumen.player.info(state.sessionId);
    });
    expect(info).toMatchObject({
      processing: { method: "local-remux", video: "copy", audio: "copy" },
      inputVideo: { pixelFormat: "yuv420p10le" },
      pixelFormat: "yuv420p10le",
    });
    expect(JSON.parse(probe).streams).toEqual([
      { codec_name: "av1", pix_fmt: "yuv420p10le" },
      { codec_name: "opus" },
    ]);
  }
  await rejectDecodes(page);
  await page.evaluate((id) => window.lumen.player.start(id), film.id);
  await expect
    .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0);
  const fallback = await page.evaluate(async () => {
    const state = await window.lumen.player.state();
    if (!state) throw new Error("Missing playback");
    return window.lumen.player.info(state.sessionId);
  });
  expect(fallback).toMatchObject({
    delivery: { kind: "original" },
    processing: { method: "local-encode", video: "h264", audio: "aac" },
    inputVideo: { pixelFormat: "yuv420p10le" },
    pixelFormat: "yuv420p",
  });
  await page.evaluate(() => window.lumen.player.stop());
});

test("desktop plays VP8 and Vorbis directly from WebM", async ({ server, admin, desktop }) => {
  await server.library(admin.accessToken, "movies", [], { "Film.webm": "playback.webm" });
  const { page } = desktop;
  await connectDesktop(page, server);
  await page.getByRole("link", { name: "movies", exact: true }).click();
  await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
  await expect
    .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0);
  expect(await page.locator("video").evaluate((v: HTMLVideoElement) => v.currentSrc)).toMatch(
    /^http:/,
  );
  await page.evaluate(() => window.lumen.player.stop());
});

for (const [encoder, codec, type, depth] of [
  ["libvpx-vp9", "vp9", "vp09.02.10.10", 10],
  ["libx265", "hevc", "hvc1.2.4.L30.B0", 10],
  ["libx264", "h264", "avc1.6e000a", 10],
  ["libx264", "h264", "avc1.64000a", 8],
] as const)
  test(`desktop preserves supported ${depth}-bit ${codec} in Matroska and recovers from a rejected copy`, async ({
    server,
    admin,
    desktop,
  }) => {
    const library = await server.library(admin.accessToken, "movies", []);
    const file = join(library.path, "Film.mkv");
    const pixelFormat = depth === 10 ? "yuv420p10le" : "yuv420p";
    await encode(
      [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24"],
        ...["-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "4"],
        ...["-pix_fmt", pixelFormat, "-c:v", encoder, "-threads", "2", "-c:a", "aac"],
        ...(codec === "hevc" ? ["-x265-params", "log-level=error"] : []),
      ],
      file,
    );
    await server.scan(admin.accessToken, library.id);
    const [film] = await server.items(admin.accessToken, library.id);
    if (!film) throw new Error("Missing movie");
    const { page } = desktop;
    await connectDesktop(page, server);
    const supported = await page.evaluate(
      (codec) => MediaSource.isTypeSupported(`video/mp4; codecs="${codec}, mp4a.40.2"`),
      type,
    );
    const probe = (source: string | Buffer) =>
      JSON.parse(
        execFileSync(
          "ffprobe",
          [
            ...["-v", "error", "-select_streams", "v:0", "-show_data_hash", "sha256"],
            ...[
              "-show_entries",
              "stream=codec_name,pix_fmt:packet=data_hash,pts_time",
              "-of",
              "json",
            ],
            typeof source === "string" ? source : "pipe:0",
          ],
          { encoding: "utf8", ...(typeof source === "string" ? {} : { input: source }) },
        ),
      );
    let media: Buffer | undefined;
    await page.route("**/file", async (route) => {
      const response = await route.fetch();
      media = await response.body();
      await route.fulfill({ response });
    });
    const play = async (retry = false) => {
      media = undefined;
      if (retry) await page.evaluate((id) => window.lumen.player.start(id), film.id);
      else {
        await page.getByRole("link", { name: "movies", exact: true }).click();
        await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
        await expect
          .poll(() => page.evaluate(() => window.lumen.player.state()))
          .toMatchObject({ paused: false });
      }
      const state = await page.evaluate(() => window.lumen.player.state());
      if (!state) throw new Error("Missing playback");
      await expect
        .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime))
        .toBeGreaterThan(0);
      const info = await page.evaluate((id) => window.lumen.player.info(id), state.sessionId);
      expect(info.delivery.kind).toBe("original");
      if (!media) throw new Error("Missing media");
      return probe(media);
    };
    const encoded = [{ codec_name: "h264", pix_fmt: "yuv420p" }];
    const first = await play();
    if (supported) {
      expect(first.streams).toEqual([{ codec_name: codec, pix_fmt: pixelFormat }]);
      expect(first.packets).toEqual(probe(file).packets);
      await rejectDecodes(page);
      const retry = await play(true);
      expect(retry.streams).toEqual(encoded);
      expect(retry.packets).not.toEqual(first.packets);
    } else expect(first.streams).toEqual(encoded);
    await page.evaluate(() => window.lumen.player.stop());
  });

test("high bitrate remux keeps a minute ahead as the playhead moves", async ({
  server,
  admin,
  desktop: { page },
}) => {
  const library = await server.library(admin.accessToken, "movies", []);
  await encode(
    [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=24"],
      ...["-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "100"],
      ...["-c:v", "libx264", "-g", "48", "-b:v", "25M", "-maxrate", "25M", "-bufsize", "25M"],
      ...["-x264-params", "nal-hrd=cbr", "-c:a", "aac"],
    ],
    join(library.path, "Film.mkv"),
  );
  await server.scan(admin.accessToken, library.id);
  await connectDesktop(page, server);
  await page.getByRole("link", { name: "movies", exact: true }).click();
  await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ paused: false });
  const id = await page.evaluate(async () => {
    const state = await window.lumen.player.state();
    if (!state) throw new Error("Missing playback");
    await window.lumen.player.pause(state.sessionId, true);
    return state.sessionId;
  });
  const video = await page.locator("video").elementHandle();
  const src = await video.evaluate((v) => {
    if (!(v instanceof HTMLVideoElement)) throw new Error("Missing video");
    v.addEventListener("emptied", () => {
      v.dataset.emptied = "true";
    });
    return v.src;
  });
  const ahead = () =>
    video.evaluate((v) =>
      v instanceof HTMLVideoElement &&
      v.buffered.length &&
      !v.seeking &&
      v.buffered.start(0) <= v.currentTime
        ? v.buffered.end(0) - v.currentTime
        : 0,
    );
  await expect.poll(ahead).toBeGreaterThanOrEqual(60);
  await page.evaluate((id) => window.lumen.player.seek(id, 32), id);
  await expect.poll(ahead).toBeGreaterThanOrEqual(60);
  expect(await ahead()).toBeLessThan(65);
  await page.evaluate((id) => window.lumen.player.seek(id, 2), id);
  await expect.poll(ahead).toBeGreaterThanOrEqual(90);

  // The replacement stream starts near 97s. All three rewind targets are outside it.
  await page.evaluate((id) => window.lumen.player.seek(id, 97), id);
  await page.evaluate(() => {
    for (let i = 0; i < 3; i++)
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
  });
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.lumen.player.state()))?.bufferedRanges[0]?.startSeconds,
    )
    .toBeCloseTo(66, 0);
  await expect.poll(ahead).toBeGreaterThan(30);
  expect(await page.evaluate(() => window.lumen.player.state())).toMatchObject({
    sessionId: id,
    positionSeconds: 67,
    paused: true,
  });
  await page.evaluate((id) => window.lumen.player.seek(id, 0), id);
  await expect.poll(ahead).toBeGreaterThanOrEqual(60);
  expect(
    await video.evaluate(
      (v) => v instanceof HTMLVideoElement && v.isConnected && !v.dataset.emptied && v.src,
    ),
  ).toBe(src);
  await page.evaluate(() => window.lumen.player.stop());
});

test("the rolling buffer keeps the playing frame between distant keyframes", async ({
  server,
  admin,
  desktop: { page },
}) => {
  const library = await server.library(admin.accessToken, "movies", []);
  await encode(
    [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=24"],
      ...["-f", "lavfi", "-i", "sine=sample_rate=48000"],
      ...["-i", join(repository, "tests/fixtures/av1-opus.mkv"), "-t", "160"],
      ...["-map", "0:v", "-map", "1:a", "-map", "2:s", "-c:s", "copy"],
      ...["-c:v", "libx264", "-g", "720", "-sc_threshold", "0", "-c:a", "aac"],
    ],
    join(library.path, "Film.mkv"),
  );
  await server.api("/me/track-preferences", {
    token: admin.accessToken,
    method: "PATCH",
    body: { subtitleLanguage: "en" },
  });
  await server.scan(admin.accessToken, library.id);
  await connectDesktop(page, server);
  await page.getByRole("link", { name: "movies", exact: true }).click();
  await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ paused: false });
  const video = page.locator("video");
  const range = () =>
    video.evaluate((v: HTMLVideoElement) => ({
      start: v.buffered.length ? v.buffered.start(0) : 0,
      end: v.buffered.length ? v.buffered.end(0) : 0,
    }));
  const id = await page.evaluate(async () => {
    const state = await window.lumen.player.state();
    if (!state) throw new Error("Missing playback");
    await window.lumen.player.pause(state.sessionId, true);
    return state.sessionId;
  });
  await expect.poll(async () => (await range()).end).toBeGreaterThanOrEqual(60);
  expect((await range()).end).toBeLessThan(65);
  // Removing even a second of video here drops everything before the keyframe at 30 s.
  await page.evaluate((id) => window.lumen.player.seek(id, 22), id);
  await expect.poll(async () => (await range()).end).toBeGreaterThanOrEqual(82);
  await page.evaluate((id) => window.lumen.player.pause(id, false), id);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(22.5);
  expect((await range()).start).toBeLessThanOrEqual(22);
  await page.evaluate((id) => window.lumen.player.seek(id, 48), id);
  await expect.poll(async () => (await range()).end).toBeGreaterThanOrEqual(108);
  const original = await video.elementHandle();
  await page.evaluate((id) => window.lumen.player.pause(id, true), id);
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.lumen.player.state()))?.bufferedRanges[0]?.endSeconds ??
        0,
    )
    .toBeGreaterThanOrEqual(108);
  const end = (await range()).end;
  await page.evaluate((id) => window.lumen.player.seek(id, 8), id);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => (v.seeking ? -1 : v.currentTime)))
    .toBeCloseTo(8, 1);
  expect((await range()).end).toBeGreaterThanOrEqual(end);
  await expect(page.locator(".player-subtitles")).toHaveText("Look by the window.");
  await page.evaluate((id) => window.lumen.player.seek(id, 94), id);
  await expect.poll(async () => (await range()).start).toBeCloseTo(30, 0);
  await expect.poll(async () => (await range()).end).toBeGreaterThanOrEqual(154);
  await page.evaluate((id) => window.lumen.player.seek(id, 8), id);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(8, 1);
  await expect.poll(async () => (await range()).end).toBeGreaterThanOrEqual(68);
  expect(await original.evaluate((v) => v.isConnected)).toBe(true);
  await expect(page.locator(".player-subtitles")).toHaveText("Look by the window.");
  await page.evaluate(() => window.lumen.player.stop());
});

test("Matroska with chapters and untagged bt709 color stays on local remux across seeks", async ({
  server,
  admin,
  desktop,
}) => {
  const library = await server.library(admin.accessToken, "movies", []);
  const chapters = join(server.root, "chapters.ffmeta");
  await writeFile(
    chapters,
    `;FFMETADATA1
[CHAPTER]
TIMEBASE=1/1000
START=0
END=4000
title=Part 1
[CHAPTER]
TIMEBASE=1/1000
START=4000
END=8000
title=Part 2
`,
  );
  const hevcFile = join(library.path, "UntaggedHevc.mkv");
  const h264File = join(library.path, "UntaggedH264.mkv");
  await encode(
    [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24"],
      ...["-f", "lavfi", "-i", "sine=sample_rate=48000", "-i", chapters],
      ...["-map", "0:v", "-map", "1:a", "-map_metadata", "2", "-t", "8"],
      ...["-pix_fmt", "yuv420p10le", "-colorspace", "bt709", "-c:v", "libx265", "-g", "24"],
      ...["-x265-params", "log-level=error:colormatrix=bt709", "-c:a", "libopus"],
    ],
    hevcFile,
  );
  await encode(
    [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24"],
      ...["-f", "lavfi", "-i", "sine=sample_rate=48000", "-i", chapters],
      ...["-map", "0:v", "-map", "1:a", "-map_metadata", "2", "-t", "8"],
      ...["-pix_fmt", "yuv420p", "-colorspace", "bt709", "-c:v", "libx264", "-g", "24"],
      ...["-threads", "2", "-c:a", "libopus"],
    ],
    h264File,
  );
  await server.scan(admin.accessToken, library.id);
  const items = await server.items(admin.accessToken, library.id);
  const hevcItem = items.find((item) => item.title === "UntaggedHevc");
  const h264Item = items.find((item) => item.title === "UntaggedH264");
  if (!hevcItem || !h264Item) throw new Error("Missing movies");
  const { page } = desktop;
  await connectDesktop(page, server);
  const hevcSupported = await page.evaluate(() =>
    MediaSource.isTypeSupported('video/mp4; codecs="hvc1.2.4.L30.B0, opus"'),
  );
  await page.getByRole("link", { name: "movies", exact: true }).click();
  await page.getByRole("button", { name: "Play UntaggedH264", exact: true }).first().click();
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ paused: false });
  await expect
    .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0);
  const h264State = await page.evaluate(() => window.lumen.player.state());
  if (!h264State) throw new Error("Missing playback");
  expect(
    await page.evaluate((id) => window.lumen.player.info(id), h264State.sessionId),
  ).toMatchObject({
    processing: { method: "local-remux", video: "copy", audio: "copy" },
    colourPrimaries: "bt709",
    colourTransfer: "iec61966-2-1",
  });
  if (hevcSupported) {
    await page.evaluate((id) => window.lumen.player.start(id), hevcItem.id);
    await expect
      .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(0);
    const hevcState = await page.evaluate(() => window.lumen.player.state());
    if (!hevcState) throw new Error("Missing HEVC playback");
    expect(
      await page.evaluate((id) => window.lumen.player.info(id), hevcState.sessionId),
    ).toMatchObject({
      processing: { method: "local-remux", video: "copy", audio: "copy" },
      pixelFormat: "yuv420p10le",
      colourPrimaries: "bt709",
      colourTransfer: "iec61966-2-1",
    });
    await page.evaluate((id) => window.lumen.player.seek(id, 5), hevcState.sessionId);
    await expect
      .poll(
        async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds ?? 0,
      )
      .toBeGreaterThanOrEqual(5);
    expect(
      await page.evaluate((id) => window.lumen.player.info(id), hevcState.sessionId),
    ).toMatchObject({
      processing: { method: "local-remux", video: "copy", audio: "copy" },
      pixelFormat: "yuv420p10le",
    });
  }
  await page.evaluate(() => window.lumen.player.stop());
});

if (process.platform === "darwin")
  test("VideoToolbox conversion recovers in software when playback fails", async ({
    server,
    admin,
    desktop,
  }) => {
    await server.library(admin.accessToken, "movies", ["Film.mp4"]);
    const { page } = desktop;
    await connectDesktop(page, server);
    const encoders: string[] = [];
    await page.route("**/file", async (route) => {
      const response = await route.fetch().catch(() => null);
      if (!response) return route.abort();
      const encoder = execFileSync(
        "ffprobe",
        [
          ...["-v", "error", "-count_packets", "-select_streams", "v"],
          ...["-show_entries", "stream_tags=encoder", "-of", "csv=p=0", "pipe:0"],
        ],
        { input: await response.body(), encoding: "utf8" },
      );
      encoders.push(encoder.trim());
      await route.fulfill({ response });
    });
    // Reject the direct MP4 so the same H.264 file needs local decoding.
    await rejectDecodes(page);
    await page.getByRole("link", { name: "movies", exact: true }).click();
    await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
    await expect
      .poll(() => page.evaluate(() => window.lumen.player.state()))
      .toMatchObject({ paused: false });
    const fixture = join(repository, "tests/fixtures/playback.mp4");
    const available =
      spawnSync("ffmpeg", [
        ...["-v", "error", "-hwaccel", "videotoolbox", "-i", fixture],
        ...["-frames:v", "1", "-an", "-c:v", "h264_videotoolbox"],
        ...["-allow_sw", "0", "-f", "null", "-"],
      ]).status === 0;
    expect(encoders).toEqual([
      expect.stringContaining(available ? "h264_videotoolbox" : "libx264"),
    ]);
    if (available) {
      await interruptDecode(page);
      await expect
        .poll(() => encoders)
        .toEqual([
          expect.stringContaining("h264_videotoolbox"),
          expect.stringContaining("libx264"),
        ]);
      await expect
        .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime))
        .toBeGreaterThan(0);
    }
    await page.evaluate(() => window.lumen.player.stop());
  });

function packets(input: string | Buffer) {
  const probe = execFileSync(
    "ffprobe",
    [
      ...["-v", "error", "-show_data_hash", "sha256"],
      "-show_entries",
      "packet=stream_index,pts_time,data_hash",
      "-of",
      "json",
      typeof input === "string" ? input : "pipe:0",
    ],
    {
      input: typeof input === "string" ? undefined : input,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  return JSON.parse(probe) as {
    packets: { stream_index: number; pts_time: string; data_hash: string }[];
  };
}

for (const audio of ["aac", "libopus"])
  test(`H.264 Matroska resumes and seeks both ways with original ${audio} and video packets`, async ({
    server,
    admin,
    desktop: { page },
  }, testInfo) => {
    const library = await server.library(admin.accessToken, "movies", []);
    const file = join(library.path, "Film.mkv");
    const captions = audio === "libopus";
    await encode(
      [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=24"],
        ...["-f", "lavfi", "-i", "sine=frequency=443:sample_rate=48000"],
        ...(captions ? ["-i", join(repository, "tests/fixtures/av1-opus.mkv")] : []),
        ...["-map", "0:v", "-map", "1:a"],
        ...(captions ? ["-map", "2:s", "-c:s", "copy"] : []),
        ...["-c:v", "libx264", "-g", "48", "-bf", "3", "-c:a", audio, "-t", "86"],
        ...(audio === "aac" ? ["-output_ts_offset", "0.021"] : []),
      ],
      file,
    );
    if (captions)
      await server.api("/me/track-preferences", {
        token: admin.accessToken,
        method: "PATCH",
        body: { subtitleLanguage: "en" },
      });
    const source = packets(file);
    source.packets.sort((a, b) => Number(a.pts_time) - Number(b.pts_time));
    // Both fixtures start on the first picture. FFprobe 6 includes audio priming in format.start_time.
    const origin = Number(source.packets.find((p) => p.stream_index === 0)?.pts_time);
    expect(origin).toBe(audio === "aac" ? 0.021 : 0);
    await server.scan(admin.accessToken, library.id);
    const [film] = await server.items(admin.accessToken, library.id);
    if (!film) throw new Error("Missing movie");
    await connectDesktop(page, server);
    await page.getByRole("link", { name: "movies", exact: true }).click();
    await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
    await expect
      .poll(() => page.evaluate(() => window.lumen.player.state()))
      .toMatchObject({ paused: false });
    let resumedVideo: Awaited<ReturnType<ReturnType<typeof page.locator>["elementHandle"]>> | null =
      null;
    for (const target of [8.35, 80, 0.35]) {
      const captured = await captureFragments(page);
      const position = await page.evaluate(
        async ({ id, target }) => {
          const player = window.lumen.player;
          if (target === 8.35) await player.start(id, target);
          const state = await player.state();
          if (!state) throw new Error("Missing playback");
          const result =
            target === 8.35
              ? await player.pause(state.sessionId, true)
              : await player.seek(state.sessionId, target);
          return result.positionSeconds;
        },
        { id: film.id, target },
      );
      if (target === 8.35) resumedVideo = await page.locator("video").elementHandle();
      else
        expect(
          await resumedVideo?.evaluate((v) => v instanceof HTMLVideoElement && v.isConnected),
        ).toBe(true);
      // Playback advances between starting the session and the first pause.
      if (target === 8.35) expect(position).toBeCloseTo(target, 0);
      else expect(position).toBeCloseTo(target, 3);
      const time = await page
        .locator("video")
        .evaluate((v: HTMLVideoElement) => (v.paused && !v.seeking ? v.currentTime : -1));
      expect(time).toBeGreaterThanOrEqual(0);
      const output = packets(captured());
      const sourceTime = position + origin;
      // Match the packet on each clock at the paused frame, including reordered pictures.
      for (const stream of [0, 1]) {
        const packet = source.packets.findLast(
          (p) => p.stream_index === stream && Number(p.pts_time) <= sourceTime,
        );
        if (!packet) throw new Error("Missing source packet");
        const pts = Number(packet.pts_time) - sourceTime + time;
        const copy = output.packets.find(
          (p) => p.stream_index === stream && Math.abs(Number(p.pts_time) - pts) < 0.002,
        );
        expect(copy?.data_hash).toBe(packet.data_hash);
      }
      if (captions && target === 8.35)
        await expect(page.locator(".player-subtitles")).toHaveText("Look by the window.");
      await testInfo.attach(`Paused at ${target}s.png`, {
        body: await page.screenshot({ scale: "css" }),
        contentType: "image/png",
      });
    }
    await page.evaluate(() => window.lumen.player.stop());
  });

for (const kind of ["video", "audio", "both", "server"] as const)
  test(`desktop converts media (${kind}), seeks and closes playback`, async ({
    server,
    admin,
    desktop,
  }, testInfo) => {
    const library = await server.library(admin.accessToken, "movies", []);
    const long = kind === "both" || kind === "server";
    execFileSync("ffmpeg", [
      "-v",
      "error",
      ...(long ? ["-stream_loop", "6"] : []),
      "-i",
      join(repository, "tests/fixtures/playback.mp4"),
      ...(kind === "video" ? ["-f", "lavfi", "-i", "sine=frequency=880:duration=20"] : []),
      ...(long
        ? ["-vf", kind === "server" ? "scale=320:180,fps=30" : "scale=320:180", "-t", "135"]
        : []),
      "-map",
      "0:v",
      "-map",
      "0:a",
      "-map",
      kind === "video" ? "1:a" : "0:a",
      "-c:v",
      kind !== "audio" ? "mpeg4" : "libx264",
      "-c:a",
      kind !== "video" ? "ac3" : "aac",
      // NUT is outside the desktop demuxer allowlist. Only the server can open that source.
      ...(kind === "server" ? ["-f", "nut"] : []),
      join(library.path, "Film.mkv"),
    ]);
    await server.scan(admin.accessToken, library.id);
    const proxy = await new NetworkProxy(server.origin).start();
    const { page } = desktop;
    try {
      await connectDesktop(page, proxy);
      await page.getByRole("link", { name: "movies", exact: true }).click();
      await page
        .getByRole("button", { name: "Play Film", exact: true })
        .first()
        .click({ force: true });
      if (kind === "server") {
        const identity = await server.api<{ capabilities?: Record<string, boolean> }>("/server");
        if (!identity.capabilities?.transcoding) {
          await expect(page.getByText(/This server does not support transcoding/)).toBeVisible();
          expect(proxy.requests.some((r) => r.path.includes("transcode=1"))).toBe(false);
          return;
        }
      }
      await expect
        .poll(() => page.evaluate(() => window.lumen.player.state()))
        .toMatchObject({ paused: false });
      const state = await page.evaluate(() => window.lumen.player.state());
      const sessionId = state?.sessionId ?? "";
      const info = await page.evaluate((id) => window.lumen.player.info(id), sessionId);
      expect(info.delivery.kind).toBe(kind === "server" ? "converted" : "original");
      const processing = {
        method: kind === "server" ? "server-conversion" : "local-encode",
        video: kind === "audio" ? "copy" : "h264",
        audio: kind === "video" ? "copy" : kind === "server" ? "aac" : "flac",
      };
      expect(info.processing).toEqual(processing);
      const event = await page.evaluate(async () =>
        (await window.lumen.player.timeline()).findLast((e) => e.kind === "media_delivery"),
      );
      expect(event?.fields).toMatchObject(processing);
      expect(proxy.requests.some((r) => r.path.includes("transcode=1"))).toBe(kind === "server");
      await expect
        .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime))
        .toBeGreaterThan(0);
      if (kind === "server") {
        await expect
          .poll(
            async () =>
              (await page.evaluate((id) => window.lumen.player.info(id), sessionId)).frameRate,
          )
          .toBeCloseTo(30, 1);
      }
      await page.evaluate((sessionId) => window.lumen.player.pause(sessionId, true), sessionId);
      const bufferedEnd = () =>
        page.evaluate(
          async () => (await window.lumen.player.state())?.bufferedRanges[0]?.endSeconds ?? 0,
        );
      if (long) {
        await expect.poll(bufferedEnd).toBeGreaterThanOrEqual(60);
        const firstEnd = await bufferedEnd();
        const paused = await page.evaluate(() => window.lumen.player.state());
        const ahead = firstEnd - (paused?.positionSeconds ?? 0);
        await testInfo.attach("Paused buffer", {
          body: JSON.stringify({ aheadSeconds: ahead, bufferedEnd: firstEnd }),
          contentType: "application/json",
        });
        expect(ahead).toBeGreaterThan(59);
        expect(firstEnd).toBeLessThan(65);
        await page.evaluate((id) => window.lumen.player.pause(id, false), sessionId);
        await expect.poll(bufferedEnd).toBeGreaterThan(firstEnd);
        await page.evaluate((id) => window.lumen.player.pause(id, true), sessionId);
      }
      const initialVideo = await page.locator("video").elementHandle();
      const target = long ? 70 : 12;
      await page.evaluate(({ sessionId, target }) => window.lumen.player.seek(sessionId, target), {
        sessionId,
        target,
      });
      await expect
        .poll(() => page.evaluate(() => window.lumen.player.state()))
        .toMatchObject({ paused: true, positionSeconds: target });
      if (long) {
        await expect.poll(bufferedEnd).toBeGreaterThan(129);
        expect(await initialVideo.evaluate((v) => v.isConnected)).toBe(true);
        const bufferedVideo = await page.locator("video").elementHandle();
        const position = async () =>
          (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds;
        const frame = 1 / (kind === "server" ? 30 : 24);
        const settledTime = () =>
          bufferedVideo.evaluate((video) =>
            video instanceof HTMLVideoElement && !video.seeking ? video.currentTime : -1,
          );
        await page.keyboard.press(".");
        await expect.poll(settledTime).toBeCloseTo(frame, 3);
        // Wait for the player to sample the element's rounded time before reversing.
        await expect.poll(position).toBe(target + (await settledTime()));
        await page.keyboard.press(",");
        await expect.poll(position).toBe(target);
        await expect.poll(settledTime).toBe(0);
        expect(
          await bufferedVideo.evaluate(
            (video) => video instanceof HTMLVideoElement && video.isConnected && video.paused,
          ),
        ).toBe(true);
        expect(await bufferedEnd()).toBeGreaterThan(129);
      }
      if (kind === "server")
        expect(proxy.requests.some((request) => request.path.includes("start=70"))).toBe(true);
      expect((await page.evaluate(() => window.lumen.player.state()))?.durationSeconds).toBe(
        long ? 135 : 20,
      );
      const second = state?.streams.filter((stream) => stream.kind === "audio")[1];
      expect(second).toBeDefined();
      if (kind === "audio") {
        await rejectDecodes(page, await encodeAttempts(desktop.app));
        await page.mouse.move(350, 300);
        await page.keyboard.press("Shift+Digit3");
        await expect(page.getByRole("alert")).toBeVisible();
        await expect(page.getByRole("combobox", { name: "Audio track" })).toContainText("Default");
        expect(await page.evaluate(() => window.lumen.player.state())).toMatchObject({
          sessionId,
          paused: true,
          positionSeconds: target,
          selectedAudioStreamId: state?.selectedAudioStreamId,
        });
        expect(proxy.requests.some((r) => r.path.endsWith("/track-choice"))).toBe(false);
        await page.keyboard.press("Escape");
      }
      await page.evaluate(
        ({ sessionId, streamId }) => window.lumen.player.selectAudio(sessionId, streamId),
        { sessionId, streamId: second?.id ?? "" },
      );
      expect((await page.evaluate(() => window.lumen.player.state()))?.selectedAudioStreamId).toBe(
        second?.id,
      );
      if (kind === "server")
        expect(proxy.requests.some((request) => request.path.includes("audioIndex=1"))).toBe(true);
      await page.evaluate(async (sessionId) => {
        await Promise.allSettled([
          window.lumen.player.seek(sessionId, 4),
          window.lumen.player.seek(sessionId, 9),
        ]);
      }, sessionId);
      await expect
        .poll(() => page.evaluate(() => window.lumen.player.state()))
        .toMatchObject({ paused: true, positionSeconds: 9 });

      const currentVideo = await page.locator("video").elementHandle();
      await page.evaluate((id) => window.lumen.player.pause(id, false), sessionId);
      expect(await currentVideo.evaluate((video) => video.isConnected)).toBe(true);
      await expect
        .poll(async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds)
        .toBeGreaterThan(9);

      if (kind === "video") {
        // The first track is silent. Check the actual output after switching and seeking.
        const tone = await currentVideo.evaluateHandle(async (element) => {
          if (!(element instanceof HTMLVideoElement)) throw new Error("Missing video");
          const options = { sampleRate: 48000, sinkId: { type: "none" as const } };
          const context = new AudioContext(options);
          const analyser = context.createAnalyser();
          context.createMediaElementSource(element).connect(analyser);
          analyser.connect(context.destination);
          await context.resume();
          return { context, analyser };
        });
        await expect
          .poll(() =>
            tone.evaluate(({ context, analyser }) => {
              const bins = new Float32Array(analyser.frequencyBinCount);
              analyser.getFloatFrequencyData(bins);
              return (bins.indexOf(Math.max(...bins)) * context.sampleRate) / analyser.fftSize;
            }),
          )
          .toBeCloseTo(880, -2);
        await tone.evaluate(({ context }) => context.close());
      }
      if (kind === "both") {
        const wire = mediaWire(desktop.app, page);
        const held = () =>
          expect.poll(async () => (await wire.snapshot()).captured?.outcome).toBe("held");
        await wire.arm("hold-unpause");
        const seeking = page.evaluate((id) => window.lumen.player.seek(id, 6), sessionId);
        void seeking.catch(() => undefined);
        try {
          await held();
          expect(await page.evaluate(() => window.lumen.player.state())).toMatchObject({
            positionSeconds: 6,
            buffering: true,
            bufferedRanges: [],
          });
          await page.evaluate((id) => window.lumen.player.pause(id, true), sessionId);
        } finally {
          await wire.release();
          await seeking;
        }
        expect(await page.locator("video").evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
        expect((await page.evaluate(() => window.lumen.player.state()))?.buffering).toBe(false);
        await page.evaluate((id) => window.lumen.player.pause(id, false), sessionId);
        const first = state?.streams.find((stream) => stream.kind === "audio");
        if (!first) throw new Error("First audio stream is missing");
        const choices = () => proxy.requests.filter((r) => r.path.endsWith("/track-choice")).length;
        const beforeChoice = choices();
        await wire.arm("hold-unpause");
        const selecting = page.evaluate(
          ({ id, stream }) => window.lumen.player.selectAudio(id, stream),
          { id: sessionId, stream: first.id },
        );
        void selecting.catch(() => undefined);
        try {
          await held();
          await page.evaluate((id) => window.lumen.player.seek(id, 8), sessionId);
        } finally {
          await wire.release();
          await selecting;
        }
        expect((await wire.snapshot()).expired).toEqual([]);
        expect(choices()).toBe(beforeChoice + 1);
        await expect
          .poll(() => page.evaluate(() => window.lumen.player.state()))
          .toMatchObject({ selectedAudioStreamId: first.id, paused: false });
      }
      if (long) {
        await page.mouse.move(350, 300);
        const timeline = page.getByRole("slider", { name: "Playback position" });
        await timeline.press("End");
        await expect
          .poll(() => page.evaluate(() => window.lumen.player.state()))
          .toMatchObject({
            sessionId,
            ended: true,
          });
        await page.mouse.move(351, 300);
        await page.getByRole("button", { name: "Resume playback" }).click();
        await expect
          .poll(() => page.evaluate(() => window.lumen.player.state()))
          .toMatchObject({
            sessionId,
            ended: false,
            paused: false,
          });
        await expect
          .poll(async () => {
            const position = (await page.evaluate(() => window.lumen.player.state()))
              ?.positionSeconds;
            return position !== undefined && position > 0 && position < 5;
          })
          .toBe(true);
      }

      if (kind === "server") {
        const wire = mediaWire(desktop.app, page);
        await page.evaluate((id) => window.lumen.player.pause(id, true), sessionId);
        await page.evaluate(() =>
          window.lumen.watch.action({ type: "create", name: "Interrupted", password: "" }),
        );
        await expect
          .poll(() =>
            page.evaluate(async () => (await window.lumen.watch.state()).group?.playback?.paused),
          )
          .toBe(true);
        await expect
          .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.readyState))
          .toBeGreaterThanOrEqual(3);
        await wire.crash();
        await expect
          .poll(
            async () =>
              (await page.evaluate(() => window.lumen.player.state()))?.sessionId ?? sessionId,
          )
          .not.toBe(sessionId);
        await page.evaluate(() => window.lumen.watch.action({ type: "leave" }));
      }
      await page.evaluate(() => window.lumen.player.stop());
      await expect.poll(() => page.evaluate(() => window.lumen.player.state())).toBeNull();
      await expect
        .poll(() =>
          proxy.requests.some(
            (request) => request.method === "DELETE" && request.path.endsWith(sessionId),
          ),
        )
        .toBe(true);
    } finally {
      await proxy.close();
    }
  });

for (const scenario of ["disabled", "cancel", "runtime-disabled", "unsupported"] as const)
  test(`desktop ${scenario} conversion ends without repeated retries or an abandoned request`, async ({
    server,
    admin,
    desktop,
  }, testInfo) => {
    await server.library(admin.accessToken, "movies", [], {
      "Film.mkv": "playback-ac3.mkv",
    });
    const identity = await server.api<{ capabilities?: Record<string, boolean> }>("/server");
    if (scenario.includes("disabled") && identity.capabilities?.transcoding) {
      const settings = await server.api<Record<string, unknown>>("/admin/transcoding-settings", {
        token: admin.accessToken,
      });
      await server.api("/admin/transcoding-settings", {
        token: admin.accessToken,
        method: "PUT",
        body: { ...settings, enabled: false },
      });
    }
    const proxy = await new NetworkProxy(server.origin).start();
    let pending = false;
    let cancelled = false;
    if (scenario === "cancel")
      proxy.intercept = async (request, response) => {
        if (!request.url?.includes("transcode=1")) return false;
        pending = true;
        response.once("close", () => {
          cancelled = true;
        });
        return true;
      };
    if (scenario === "unsupported")
      proxy.intercept = async (request, response) => {
        if (request.url !== "/api/v1/server") return false;
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            ...identity,
            capabilities: { ...identity.capabilities, transcoding: false },
          }),
        );
        return true;
      };
    const { page } = desktop;
    try {
      await connectDesktop(page, proxy);
      const overlay = await desktopPlayerPage(desktop.app);
      const encodes = await encodeAttempts(desktop.app);
      if (scenario !== "runtime-disabled") await rejectDecodes(page, 1 + encodes);
      await page.getByRole("link", { name: "movies", exact: true }).click();
      await page
        .getByRole("button", { name: "Play Film", exact: true })
        .first()
        .click({ force: true });
      if (scenario === "runtime-disabled") {
        await expect
          .poll(() => page.evaluate(() => window.lumen.player.state()))
          .toMatchObject({ paused: false });
        expect(proxy.requests.some((request) => request.path.includes("transcode=1"))).toBe(false);
        await rejectDecodes(page, encodes);
        await interruptDecode(page);
      }
      if (!identity.capabilities?.transcoding || scenario === "unsupported") {
        await expect(overlay.getByText(/This server does not support transcoding/)).toBeVisible();
        expect(proxy.requests.some((request) => request.path.includes("transcode=1"))).toBe(false);
      } else if (scenario === "cancel") {
        await expect.poll(() => pending).toBe(true);
        await page.evaluate(() => window.lumen.player.stop());
        await expect.poll(() => cancelled, { timeout: 3000 }).toBe(true);
      } else {
        await expect(overlay.getByText(/Server transcoding is unavailable/)).toBeVisible();
        expect(proxy.requests.filter((r) => r.path.includes("transcode=1"))).toHaveLength(1);
      }
      await expect.poll(() => page.evaluate(() => window.lumen.player.state())).toBeNull();
      await expect
        .poll(() =>
          proxy.requests.some(
            (request) =>
              request.method === "DELETE" && request.path.includes("/playback/sessions/"),
          ),
        )
        .toBe(true);
    } finally {
      await testInfo.attach("Media requests", {
        body: JSON.stringify(proxy.requests),
        contentType: "application/json",
      });
      await proxy.close();
    }
  });

const film720 = [
  ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24"],
  ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "40"],
  ...["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac"],
];

test("desktop moves between the original and converted qualities, and between qualities without reloading", async ({
  server,
  admin,
  desktop,
}) => {
  // The released server a desktop release is checked against may predate converted qualities.
  const info = await server.api<{ capabilities?: Record<string, boolean> }>("/server");
  test.skip(info.capabilities?.adaptiveStreaming !== true, "The server predates qualities");
  const library = await server.library(admin.accessToken, "movies", []);
  await encode(film720, join(library.path, "Film.mkv"));
  await server.scan(admin.accessToken, library.id);
  const proxy = await new NetworkProxy(server.origin).start();
  const { page } = desktop;
  try {
    await connectDesktop(page, proxy);
    await page.getByRole("link", { name: "movies", exact: true }).click();
    await page
      .getByRole("button", { name: "Play Film", exact: true })
      .first()
      .click({ force: true });
    const state = () => page.evaluate(() => window.lumen.player.state());
    // Without a saved choice the original plays, and nothing moves it on its own.
    await expect.poll(state).toMatchObject({
      paused: false,
      quality: { choice: "original", playing: "original" },
    });
    const sessionId = (await state())?.sessionId ?? "";
    expect((await state())?.quality?.options.map((option) => option.id)).toEqual([
      "original",
      "720p",
      "480p",
      "360p",
    ]);
    const choose = (choice: string) =>
      page.evaluate(
        ({ sessionId, choice }) => window.lumen.player.selectQuality(sessionId, choice),
        { sessionId, choice },
      );
    const height = () =>
      page.locator("video").evaluate((video: HTMLVideoElement) => video.videoHeight);
    const masters = () =>
      proxy.requests.filter((request) => request.path.includes("/master.m3u8")).length;

    // Leaving the original reloads the player once, onto converted pieces.
    await choose("360p");
    await expect.poll(state).toMatchObject({ quality: { choice: "360p", playing: "360p" } });
    await expect.poll(height).toBe(360);
    expect(masters()).toBe(1);
    expect(await page.evaluate((id) => window.lumen.player.info(id), sessionId)).toMatchObject({
      delivery: { kind: "adaptive", rendition: "360p" },
      processing: { method: "server-adaptive", video: "h264", audio: "aac" },
      inputVideo: { pixelFormat: "yuv420p" },
      pixelFormat: null,
      colourTransfer: null,
      protocol: "HLS over http",
      quality: { choice: "360p", playing: "360p" },
    });

    // The bridge holds 360p well ahead of the playhead.
    await expect
      .poll(async () => (await state())?.bufferedRanges.at(-1)?.endSeconds ?? 0)
      .toBeGreaterThanOrEqual(28);

    // A manual pick is never served a worse piece the player has not read yet, even one already held, so
    // those pieces stop counting as buffered until 720p arrives. Neither the pick nor a seek
    // between converted pieces reloads the player.
    const pieces720 = latch();
    proxy.intercept = async (request) => {
      if (/\/adaptive\/0\/720p\//u.test(request.url ?? "")) await pieces720.promise;
      return false;
    };
    await choose("720p");
    await expect
      .poll(async () => {
        const current = await state();
        return (current?.bufferedRanges.at(-1)?.endSeconds ?? 0) - (current?.positionSeconds ?? 0);
      })
      .toBeLessThan(16);
    pieces720.release();
    await page.evaluate((id) => window.lumen.player.seek(id, 24), sessionId);
    await expect.poll(height).toBe(720);
    await expect.poll(state).toMatchObject({ paused: false, quality: { playing: "720p" } });
    await expect.poll(async () => (await state())?.positionSeconds ?? 0).toBeGreaterThanOrEqual(24);
    expect(masters()).toBe(1);
    expect(proxy.requests.some((request) => /\/adaptive\/0\/720p\/6\.ts/u.test(request.path))).toBe(
      true,
    );

    await choose("original");
    await expect
      .poll(state)
      .toMatchObject({ quality: { choice: "original", playing: "original" } });
    await expect.poll(height).toBe(720);
    expect(masters()).toBe(1);

    // Turning transcoding off mid-playback falls back to the original and keeps only Original.
    const transcoding = await server.api<Record<string, unknown>>("/admin/transcoding-settings", {
      token: admin.accessToken,
    });
    await server.api("/admin/transcoding-settings", {
      token: admin.accessToken,
      method: "PUT",
      body: { ...transcoding, enabled: false },
    });
    await choose("480p");
    await expect
      .poll(async () => (await state())?.quality?.options.map((option) => option.id))
      .toEqual(["original"]);
    expect((await state())?.quality).toMatchObject({ choice: "original", playing: "original" });
    await expect.poll(height).toBe(720);
    await page.evaluate(() => window.lumen.player.stop());
    expect(
      proxy.requests.filter(
        (request) => request.method === "DELETE" && request.path.endsWith(sessionId),
      ),
    ).toHaveLength(1);
  } finally {
    await proxy.close();
  }
});

test("desktop Auto starts on converted pieces and a seek keeps it there", async ({
  server,
  admin,
  desktop,
}) => {
  const info = await server.api<{ capabilities?: Record<string, boolean> }>("/server");
  test.skip(info.capabilities?.qualityMemory !== true, "The server predates saved qualities");
  const library = await server.library(admin.accessToken, "movies", []);
  await encode(film720, join(library.path, "Film.mkv"));
  await server.scan(admin.accessToken, library.id);
  await server.api("/me/track-preferences", {
    token: admin.accessToken,
    method: "PATCH",
    body: { quality: "auto" },
  });
  const proxy = await new NetworkProxy(server.origin).start();
  const { page } = desktop;
  try {
    await connectDesktop(page, proxy);
    await page.getByRole("link", { name: "movies", exact: true }).click();
    await page
      .getByRole("button", { name: "Play Film", exact: true })
      .first()
      .click({ force: true });
    const state = () => page.evaluate(() => window.lumen.player.state());
    // A local link has room for the original, and Auto still plays converted pieces. Nothing
    // moves Auto off the original once there, so reaching one proves where it started.
    await expect.poll(state).toMatchObject({ paused: false, quality: { choice: "auto" } });
    await expect.poll(async () => (await state())?.quality?.playing).toMatch(/^\d+p$/u);
    const sessionId = (await state())?.sessionId ?? "";
    await page.evaluate((id) => window.lumen.player.seek(id, 30), sessionId);
    await expect.poll(async () => (await state())?.positionSeconds ?? 0).toBeGreaterThanOrEqual(30);
    expect((await state())?.quality).toMatchObject({
      choice: "auto",
      playing: expect.stringMatching(/^\d+p$/u),
    });
    await rejectDecodes(page);
    await expect(
      page.evaluate((id) => window.lumen.player.selectQuality(id, "original"), sessionId),
    ).rejects.toThrow();
    await expect
      .poll(state)
      .toMatchObject({ quality: { choice: "auto", playing: expect.stringMatching(/^\d+p$/u) } });
    await expect
      .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.paused))
      .toBe(false);
  } finally {
    await proxy.close();
  }
});

test("the last toolbar click wins when resume is still in flight", async ({
  server,
  admin,
  desktop,
}) => {
  await server.library(admin.accessToken, "movies", [], { "Film.mkv": "playback-ac3.mkv" });
  const { page, app } = desktop;
  const wire = mediaWire(app, page);
  await page.clock.install();
  await connectDesktop(page, server);
  await page.getByRole("link", { name: "movies", exact: true }).click();
  const button = page.locator(".media-player-play");
  // The initial session must drive the toolbar even before its first progress update.
  await wire.arm("hold-sample");
  try {
    await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
    await expect.poll(async () => (await wire.snapshot()).captured?.outcome).toBe("held");
    await expect(button).toBeEnabled();
    expect(await button.getAttribute("aria-label")).toBe("Pause playback");
  } finally {
    await wire.release();
  }
  await wire.arm("hold-pause-request");
  try {
    await button.click();
    await expect.poll(async () => (await wire.snapshot()).captured?.outcome).toBe("held");
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const unsubscribe = window.lumen.player.onState((state) => {
            if (!state) return;
            unsubscribe();
            resolve();
          });
        }),
    );
    await expect(button).toHaveAccessibleName("Resume playback");
    expect((await wire.snapshot()).captured?.outcome).toBe("held");
  } finally {
    await wire.release();
  }
  await expect
    .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.paused))
    .toBe(true);
  await wire.arm("hold-unpause");
  try {
    await button.click();
    await expect.poll(async () => (await wire.snapshot()).captured?.outcome).toBe("held");
    const label = await button.getAttribute("aria-label");
    await button.click();
    expect(label).toBe("Pause playback");
  } finally {
    await wire.release();
  }
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ paused: true });
  await expect
    .poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.paused))
    .toBe(true);
  await expect(button).toHaveAccessibleName("Resume playback");
  await expect.poll(async () => (await wire.snapshot()).captured?.error).toBe("success");
  expect((await wire.snapshot()).expired).toEqual([]);

  const video = page.locator("video");
  const toolbar = page.locator(".media-player-console");
  const settings = page.locator(".media-player-settings > button");
  const windowHandle = await app.browserWindow(page);
  const expectViewport = async () => {
    // Windows reports fullscreen before Chromium has laid out the new viewport.
    const size = await windowHandle.evaluate((window) => window.getContentSize());
    await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual(size);
  };
  const idle = async () => {
    await page.mouse.move(350, 300);
    await expect(page.locator(".media-player-video-hit-target:hover")).toBeVisible();
    await page.clock.fastForward(4000);
    await expect(toolbar).toBeHidden();
  };
  // A small CI display can already be at the app's minimum. Start smaller so resize really fires.
  await windowHandle.evaluate((window) => {
    if (window.isMaximized()) window.unmaximize();
    window.setMinimumSize(960, 640);
    window.setSize(960, 640);
  });
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(960);
  const narrowWidth = await page.evaluate(() => innerWidth);
  await expectViewport();
  await idle();
  await windowHandle.evaluate((window) => {
    window.setMinimumSize(1024, 680);
    window.setSize(1024, 680);
  });
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeGreaterThan(narrowWidth);
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(1024);
  await expect(toolbar).toBeVisible();
  await page.mouse.move(-1, 200);
  await page.clock.fastForward(4000);
  await expect(toolbar).toBeHidden();
  await page.mouse.move(1, 200);
  await expect(toolbar).toBeVisible();
  await idle();
  // Re-entering a restored window can deliver a mouse entry without a pointer move.
  await page.evaluate(() => document.dispatchEvent(new MouseEvent("mouseenter")));
  await expect(toolbar).toBeVisible();
  for (const fullscreen of [false, true, false]) {
    await page.evaluate((full) => window.lumen.player.fullscreen(full), fullscreen);
    await expect
      .poll(() => page.evaluate(() => window.lumen.player.fullscreenState()))
      .toBe(fullscreen);
    await expectViewport();
    // Fullscreen can restore the native pointer over the controls. Exercise them before timing idle.
    await page.mouse.move(360, 310);
    await expect(
      page.getByRole("button", { name: fullscreen ? "Exit fullscreen" : "Enter fullscreen" }),
    ).toBeVisible();
    await button.click();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
    await button.click();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
    await idle();
    await page.mouse.move(351, 300);
    await expect(settings).toBeVisible();
    const box = await settings.boundingBox();
    if (!box) throw new Error("Missing settings button");
    await idle();
    // Enter the hidden toolbar in a single move, then rest on a control.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await expect(settings).toBeVisible();
    await page.clock.fastForward(4000);
    await expect(settings).toBeVisible();
    await settings.click();
    await expect(page.locator(".media-player-settings-panel")).toBeVisible();
    await settings.click();
  }
  await page.clock.resume();
});

test("sync speed transitions keep pitch and audio continuous through normal speed", async ({
  server,
  admin,
  desktop,
}, testInfo) => {
  const library = await server.library(admin.accessToken, "movies", []);
  await encode(
    [
      ...["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=24"],
      ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"],
      ...["-ac", "2", "-c:a", "libopus", "-c:v", "libx264", "-t", "20"],
    ],
    join(library.path, "Film.mkv"),
  );
  await server.scan(admin.accessToken, library.id);
  const { page, app } = desktop;
  await connectDesktop(page, server);
  await page.getByRole("link", { name: "movies", exact: true }).click();
  await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
  await expect.poll(() => mediaWire(app, page).position()).toBeGreaterThan(0.1);
  // Capture Chromium's output after speed correction. FFmpeg alone cannot detect a transition glitch.
  const worklet = pathToFileURL(join(repository, "tests/e2e/support/audio-capture.mjs")).href;
  const rates = [1, 1.005, 1.01, 1, 0.995, 0.99, 1];
  const frames = 24576;
  const context = await page.evaluateHandle(() => {
    const options = { sampleRate: 48000, sinkId: { type: "none" as const } };
    return new AudioContext(options);
  });
  const video = page.locator("video");
  const graph = await video.evaluateHandle(connectWatchAudio, context);
  const pcm = await video.evaluate(
    async (video: HTMLVideoElement, { worklet, rates, frames, context, graph }) => {
      try {
        await context.audioWorklet.addModule(worklet);
        const capture = new AudioWorkletNode(context, "audio-capture", {
          numberOfInputs: 2,
          processorOptions: { frames },
        });
        const samples = new Float32Array(frames * rates.length);
        const raw = new Float32Array(samples.length);
        const recording = new Promise<void>((resolve, reject) => {
          let step = 0;
          video.playbackRate = rates[step] ?? 1;
          capture.onprocessorerror = () => reject(new Error("Audio capture failed"));
          capture.port.onmessage = ({ data }: MessageEvent<[Float32Array, Float32Array]>) => {
            samples.set(data[0], step * frames);
            raw.set(data[1], step * frames);
            const next = rates[++step];
            if (next !== undefined) video.playbackRate = next;
            else {
              capture.port.close();
              resolve();
            }
          };
        });
        graph.output.connect(capture);
        graph.source.connect(capture, 0, 1);
        capture.connect(context.destination);
        await context.resume();
        await recording;
        return {
          output: new Uint8Array(samples.buffer).toBase64(),
          raw: new Uint8Array(raw.buffer).toBase64(),
        };
      } finally {
        await context.close();
      }
    },
    { worklet, rates, frames, context, graph },
  );
  const audio = Buffer.from(pcm.output, "base64");
  await testInfo.attach("sync-48000-mono.f32le", {
    body: audio,
    contentType: "application/octet-stream",
  });
  // Skip device startup. The 440 Hz tone is split over two channels.
  const startupFrames = 9600;
  const options = {
    channels: 1,
    energyChannel: 0,
    tones: [0],
    minEnergy: 0.125 ** 2 / 6,
  };
  const measurements = analyzeAudioTransition(audio, startupFrames * 4, audio.length, options);
  // A player stuck at 1× would also preserve pitch. Check the actual resampled audio too.
  const raw = analyzeAudioTransition(
    Buffer.from(pcm.raw, "base64"),
    startupFrames * 4,
    audio.length,
    {
      ...options,
      pitchToleranceHz: 5,
    },
  );
  for (const [step, rate] of rates.entries()) {
    const endMs = ((step + 1) * frames - startupFrames) / 48;
    const settled = (analysis: typeof measurements) =>
      analysis.pitch.findLast((window) => window.offsetMs + analysis.pitchWindowMs <= endMs)
        ?.frequenciesHz[0];
    expect(settled(raw)).toBeCloseTo(rate * 440, 0);
    expect(settled(measurements)).toBeCloseTo(440, 0);
  }
  await testInfo.attach("Audio transitions", {
    body: JSON.stringify(measurements),
    contentType: "application/json",
  });
});
