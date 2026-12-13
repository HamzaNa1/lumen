import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { connectDesktop, desktopPlayerPage, expect, test } from "./support/desktop";
import { NetworkProxy } from "./support/proxy";
import { repository } from "./support/server";

// Normalize the subtitle canvas to a small grid so the same checks cover every display scale.
const painted = (canvas: Locator, x = 0, y = 0, width = 64, height = 36) =>
  canvas.evaluate(
    (element, { x, y, width, height }) => {
      const sample = document.createElement("canvas");
      sample.width = 64;
      sample.height = 36;
      const context = sample.getContext("2d");
      if (!context) throw new Error("Missing canvas context");
      context.drawImage(element as HTMLCanvasElement, 0, 0, 64, 36);
      const pixels = context.getImageData(x, y, width, height).data;
      return pixels.reduce((max, value, i) => (i % 4 === 3 ? Math.max(value, max) : max), 0);
    },
    { x, y, width, height },
  );

test("real multitrack media exposes languages and roles and remembers independent choices after reopening", async ({
  server,
  admin,
  desktop,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", []);
  const subtitles = join(server.root, "subtitles.srt");
  await writeFile(
    subtitles,
    `1
00:00:00,000 --> 00:00:04,000
E2E subtitles

2
00:00:05,000 --> 00:00:10,000
I almost got caught.

3
00:00:12,000 --> 00:00:14,000
Third subtitle
More words
`,
  );
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      join(repository, "tests/fixtures/playback.mp4"),
      "-i",
      subtitles,
      "-map",
      "0:v",
      "-map",
      "0:a",
      "-map",
      "0:a",
      "-map",
      "0:a",
      "-map",
      "1:s",
      "-map",
      "1:s",
      "-c",
      "copy",
      // FFmpeg 6 shifts the whole MKV by 21 ms if it keeps the negative AAC priming packet.
      "-bsf:a",
      "noise=drop='lt(pts,0)'",
      "-metadata:s:a:0",
      "language=eng",
      "-metadata:s:a:1",
      "language=jpn",
      "-metadata:s:a:2",
      "language=eng",
      "-metadata:s:a:2",
      "title=Commentary",
      "-disposition:a:2",
      "comment",
      "-metadata:s:s:0",
      "language=eng",
      "-disposition:s:0",
      "forced",
      "-metadata:s:s:1",
      "language=eng",
      "-disposition:s:1",
      "hearing_impaired",
      join(library.path, "Tracks.mkv"),
    ],
    { timeout: 15000 },
  );
  await server.scan(token, library.id);
  const proxy = await new NetworkProxy(server.origin).start();
  let failSave = false;
  proxy.intercept = async (request, response) => {
    if (failSave && request.url?.endsWith("/track-choice")) {
      response
        .writeHead(503, { "content-type": "application/json" })
        .end('{"message":"Unavailable"}');
      return true;
    }
    return false;
  };
  try {
    await connectDesktop(desktop.page, proxy);
    await desktop.page.getByRole("link", { name: "movies", exact: true }).click();
    await desktop.page
      .getByRole("button", { name: "Play Tracks", exact: true })
      .first()
      .click({ force: true });
    await expect
      .poll(() => desktop.page.evaluate(() => window.lumen.player.state()))
      .toMatchObject({ paused: false });
    const state = await desktop.page.evaluate(() => window.lumen.player.state());
    expect(state?.streams).toHaveLength(5);
    const english = state?.streams.find(
      (stream) => stream.kind === "audio" && stream.language === "eng" && !stream.commentary,
    );
    const commentary = state?.streams.find((stream) => stream.commentary);
    const forced = state?.streams.find((stream) => stream.kind === "subtitle" && stream.forced);
    const sdh = state?.streams.find((stream) => stream.hearingImpaired);
    expect(commentary).toMatchObject({ language: "eng", codec: "aac" });
    expect(forced).toBeDefined();
    expect(sdh).toBeDefined();
    const sessionId = state?.sessionId ?? "";
    const loading = await desktop.page.evaluate(
      async ({ sessionId, audio, subtitle }) => {
        const pending: string[] = [];
        const unsubscribe = window.lumen.player.onState((state) => {
          if (state?.selectedSubtitleStreamId === null && state.loadingSubtitleStreamId)
            pending.push(state.loadingSubtitleStreamId);
        });
        await Promise.all([
          window.lumen.player.selectAudio(sessionId, audio),
          window.lumen.player.selectSubtitle(sessionId, subtitle),
        ]);
        unsubscribe();
        return pending;
      },
      { sessionId, audio: commentary?.id ?? "", subtitle: forced?.id ?? "" },
    );
    expect(loading).toContain(forced?.id);
    await expect
      .poll(() => desktop.page.evaluate(() => window.lumen.player.state()))
      .toMatchObject({
        selectedAudioStreamId: commentary?.id,
        selectedSubtitleStreamId: forced?.id,
        loadingSubtitleStreamId: null,
      });
    await expect
      .poll(() =>
        desktop.page
          .locator("video")
          .evaluate(
            (video: HTMLVideoElement) =>
              (video.textTracks[0]?.activeCues?.[0] as VTTCue | undefined)?.text,
          ),
      )
      .toContain("E2E subtitles");
    await desktop.page.evaluate(async (sessionId) => {
      await window.lumen.player.pause(sessionId, true);
      await window.lumen.player.seek(sessionId, 8.3);
    }, sessionId);
    const captions = desktop.page.locator(".player-subtitles");
    await expect(captions).toHaveText("I almost got caught.");
    const original = await desktop.page.locator("video").elementHandle();
    const frame = () =>
      original.evaluate((v) => {
        if (!(v instanceof HTMLVideoElement) || !v.isConnected || !v.paused)
          throw new Error("Lost paused video");
        return { position: v.currentTime, buffered: v.buffered.end(0) };
      });
    const before = await frame();
    await desktop.page.evaluate(
      async ({ sessionId, first, last }) => {
        await window.lumen.player.selectAudio(sessionId, first);
        await window.lumen.player.selectAudio(sessionId, last);
      },
      { sessionId, first: english?.id ?? "", last: commentary?.id ?? "" },
    );
    const after = await frame();
    expect(after.position).toBe(before.position);
    expect(after.buffered).toBeGreaterThanOrEqual(before.buffered);
    // Reopen the decoder midway through a cue, as on a seek outside the buffered range.
    await desktop.page.evaluate((id) => window.lumen.player.audioOutput(id, "stereo"), sessionId);
    const video = desktop.page.locator("video");
    const cues = () =>
      video.evaluate((v: HTMLVideoElement) =>
        // A copied stream can also contain cues from before the paused frame.
        Array.from(v.textTracks[0]?.cues ?? [])
          .filter((cue) => cue.endTime > v.currentTime)
          .map((cue) => ({
            start: Math.max(0, cue.startTime - v.currentTime),
            end: cue.endTime - v.currentTime,
            text: (cue as VTTCue).text,
          })),
      );

    await expect(captions).toHaveText("I almost got caught.");
    await expect.poll(cues).toMatchObject([
      { start: 0, end: expect.closeTo(1.7, 2), text: "I almost got caught." },
      {
        start: expect.closeTo(3.7, 2),
        end: expect.closeTo(5.7, 2),
        text: "Third subtitle\nMore words",
      },
    ]);
    const canvas = desktop.page.locator("canvas.player-text");
    await expect.poll(() => painted(canvas)).toBeGreaterThan(0);
    await desktop.page.evaluate((id) => window.lumen.player.seek(id, 11), sessionId);
    await expect(captions).toBeEmpty();
    await expect(canvas).toBeHidden();
    await desktop.page.evaluate((id) => window.lumen.player.seek(id, 13), sessionId);
    await expect(captions).toHaveText("Third subtitle More words");
    await expect(canvas).toBeVisible();
    await expect.poll(() => painted(canvas)).toBeGreaterThan(0);
    const playerState = () => desktop.page.evaluate(() => window.lumen.player.state());
    const heldVideo = await video.elementHandle();
    for (const key of ["v", "j", "Shift+KeyJ", "j"]) {
      await desktop.page.keyboard.press(key);
      await expect(canvas).toBeVisible({ visible: key === "j" });
      expect(
        await heldVideo.evaluate((v) => v instanceof HTMLVideoElement && v.isConnected && v.paused),
      ).toBe(true);
      await expect.poll(playerState).toMatchObject({
        positionSeconds: expect.closeTo(13, 3),
        selectedSubtitleStreamId: key === "j" ? forced?.id : null,
        loadingSubtitleStreamId: null,
      });
    }
    for (const [key, subtitle] of [
      ["j", sdh],
      ["Shift+KeyJ", forced],
    ] as const) {
      await desktop.page.keyboard.press(key);
      await expect.poll(playerState).toMatchObject({
        paused: true,
        positionSeconds: expect.closeTo(13, 3),
        selectedSubtitleStreamId: subtitle?.id,
        loadingSubtitleStreamId: null,
      });
      await expect(captions).toHaveText("Third subtitle More words");
    }
    for (const track of state?.streams.filter((stream) => stream.kind === "audio") ?? []) {
      await desktop.page.keyboard.press("Shift+Digit3");
      await expect.poll(playerState).toMatchObject({
        paused: true,
        positionSeconds: expect.closeTo(13, 3),
        selectedAudioStreamId: track.id,
      });
      await expect(captions).toHaveText("Third subtitle More words");
    }
    await desktop.page.evaluate(() => window.lumen.player.stop());
    await desktop.page.evaluate((itemId) => window.lumen.player.start(itemId), state?.itemId ?? "");
    await expect
      .poll(() => desktop.page.evaluate(() => window.lumen.player.state()))
      .toMatchObject({
        selectedAudioStreamId: commentary?.id,
        selectedSubtitleStreamId: forced?.id,
      });
    const current = await desktop.page.evaluate(() => window.lumen.player.state());
    await desktop.page.evaluate(
      (sessionId) => window.lumen.player.selectSubtitle(sessionId, null),
      current?.sessionId ?? "",
    );
    expect(current?.trackPreferences).toMatchObject({
      audioLanguage: "en",
      subtitleLanguage: null,
    });
    const overlay = await desktopPlayerPage(desktop.app);
    // Playback controls auto-hide after idle; move the pointer in the overlay before opening settings.
    await overlay.mouse.move(300, 300);
    await overlay.mouse.move(310, 310);
    await overlay.getByRole("button", { name: "Playback settings", exact: true }).click();
    await overlay.getByRole("combobox", { name: "Audio track" }).click();
    const marked = overlay.getByRole("option", { name: / · Default$/ });
    await expect(marked).toHaveCount(1);
    await expect(marked).not.toContainText("Commentary");
    const deliveries = () =>
      overlay.evaluate(
        async () =>
          (await window.lumen.player.timeline()).filter((event) => event.kind === "media_delivery")
            .length,
      );
    const beforeReset = await deliveries();
    await marked.click();
    await expect
      .poll(() => desktop.page.evaluate(() => window.lumen.player.state()))
      .toMatchObject({ selectedAudioStreamId: english?.id, selectedSubtitleStreamId: null });
    await overlay.evaluate(
      (id) => window.lumen.player.retryTrackMemory(id),
      current?.sessionId ?? "",
    );
    expect(await deliveries()).toBe(beforeReset);
    // Picking the default follows the settings again rather than remembering English for this title.
    await server.api("/me/track-preferences", {
      token,
      method: "PATCH",
      body: { audioLanguage: "ja" },
    });
    await desktop.page.evaluate(() => window.lumen.player.stop());
    await desktop.page.evaluate((itemId) => window.lumen.player.start(itemId), state?.itemId ?? "");
    const japanese = state?.streams.find((stream) => stream.language === "jpn");
    await expect
      .poll(() => desktop.page.evaluate(() => window.lumen.player.state()))
      .toMatchObject({
        selectedAudioStreamId: japanese?.id,
        selectedSubtitleStreamId: null,
        trackPreferences: { audioLanguage: "ja", subtitleLanguage: null },
      });
    const reopened = await desktop.page.evaluate(() => window.lumen.player.state());
    const settings = overlay.getByRole("button", { name: "Playback settings", exact: true });
    if (await overlay.locator(".media-player-settings-panel").isVisible()) await settings.click();
    await expect(overlay.locator(".media-player-settings-panel")).toBeHidden();
    failSave = true;
    await desktop.page.evaluate(({ id, audio }) => window.lumen.player.selectAudio(id, audio), {
      id: reopened?.sessionId ?? "",
      audio: commentary?.id ?? "",
    });
    expect(await desktop.page.evaluate(() => window.lumen.player.state())).toMatchObject({
      selectedAudioStreamId: commentary?.id,
      trackMemoryError: expect.stringContaining("Could not save"),
    });
    const retry = overlay.getByRole("button", { name: "Retry saving choice" });
    await expect(retry).toBeVisible();
    failSave = false;
    await retry.click();
    await expect(retry).toBeHidden();
    expect(await desktop.page.evaluate(() => window.lumen.player.state())).toMatchObject({
      trackMemoryError: null,
    });
    failSave = true;
    await desktop.page.evaluate(
      (id) => window.lumen.player.selectSubtitle(id, null),
      reopened?.sessionId ?? "",
    );
    await desktop.page.evaluate(
      (id) => window.lumen.player.dismissTrackMemoryError(id),
      reopened?.sessionId ?? "",
    );
    expect(await desktop.page.evaluate(() => window.lumen.player.state())).toMatchObject({
      trackMemoryError: null,
      selectedSubtitleStreamId: null,
    });
    await desktop.page.evaluate(() => window.lumen.player.stop());
  } finally {
    await proxy.close();
  }
});

test("ASS dialogue keeps its picture coordinates and hides typesetting comments after a seek", async ({
  server,
  admin,
  desktop,
}) => {
  const library = await server.library(admin.accessToken, "movies", []);
  const script = join(server.root, "dialogue.ass");
  await writeFile(
    script,
    String.raw`[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720
ScaledBorderAndShadow: yes
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,44,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,2.5,0,2,20,20,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,Wait by the entrance to the garden, Annie{*}-chan{*}.
Dialogue: 1,0:00:00.00,0:00:03.00,Default,,0,0,0,,{\an8}Above {\i1}the{\i0} picture
Dialogue: 2,0:00:06.00,0:00:09.00,Default,,0,0,0,,We should hurry back,\Nbefore the last train leaves.
Dialogue: 0,0:00:06.00,0:00:09.00,Default,,0,0,0,,{\an7\pos(0,0)\clip(500,200,600,300)\bord0\p1}m 0 0 l 1280 0 1280 720 0 720
Dialogue: 0,0:00:10.00,0:00:14.00,Default,,0,0,0,,{\pos(320,180)\an5}Positioned
`,
  );
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=640x360:r=24"],
    ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-i", script],
    ...["-map", "0:v", "-map", "1:a", "-map", "2:s", "-ac", "2"],
    ...["-c:a", "libopus", "-c:v", "libx264", "-c:s", "copy", "-t", "20"],
    join(library.path, "Film.mkv"),
  ]);
  await server.scan(admin.accessToken, library.id);
  const { page, app } = desktop;
  await connectDesktop(page, server);
  const win = await app.browserWindow(page);
  await win.evaluate((w) => w.setSize(1024, 1100));
  await page.getByRole("link", { name: "movies", exact: true }).click();
  await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ paused: false });
  await page.evaluate(async () => {
    const player = window.lumen.player,
      state = await player.state();
    const sub = state?.streams.find((s) => s.kind === "subtitle");
    if (!state || !sub) throw new Error("Missing ASS track");
    await player.pause(state.sessionId, true);
    await player.seek(state.sessionId, 1);
    await player.selectSubtitle(state.sessionId, sub.id);
  });
  const layer = page.locator(".watch-surface");
  await expect(layer).toContainText("Annie-chan.");
  await expect(layer).toContainText("Above the picture");
  await expect(layer).not.toContainText("{");
  const seek = async (t: number) =>
    page.evaluate(async (t) => {
      const player = window.lumen.player,
        state = await player.state();
      if (!state) throw new Error("Missing player");
      await player.seek(state.sessionId, t);
    }, t);
  const canvas = layer.locator("canvas.player-ass");
  await seek(7);
  await expect(layer).toContainText("before the last train leaves.");
  await expect.poll(() => painted(canvas, 27, 12, 1, 1)).toBeGreaterThan(240);
  expect(await painted(canvas, 32, 12, 1, 1)).toBe(0);
  await seek(11);
  await page.evaluate(async () => {
    const player = window.lumen.player;
    const state = await player.state();
    if (!state?.selectedSubtitleStreamId) throw new Error("Missing subtitle");
    await player.audioOutput(state.sessionId, "stereo");
  });

  await expect(layer).toContainText("Positioned");
  await expect.poll(() => painted(canvas, 15, 8, 2, 2)).toBeGreaterThan(0);
  expect(await painted(canvas, 27, 12, 1, 1)).toBe(0);
  await page.evaluate(() => window.lumen.player.stop());
});
