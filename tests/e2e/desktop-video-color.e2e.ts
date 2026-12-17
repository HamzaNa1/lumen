import { join } from "node:path";
import { playbackInfoValue } from "./support/browser";
import { connectDesktop, expect, test } from "./support/desktop";
import { encodeHdrChart } from "./support/encode";

// Independent source values from the SDR chart, before YUV encoding or display processing.
const sdr = [
  [0, 0, 0],
  [32, 32, 32],
  [64, 64, 64],
  [128, 128, 128],
  [192, 192, 192],
  [255, 255, 255],
  [160, 80, 64],
  [64, 144, 96],
  [64, 96, 160],
  [192, 144, 112],
];

for (const range of ["SDR", "HDR10"] as const)
  test(`composited playback preserves ${range} shadows and highlights`, async ({
    server,
    admin,
    desktop,
  }, testInfo) => {
    if (range === "HDR10") {
      const library = await server.library(admin.accessToken, "movies", []);
      await encodeHdrChart(join(library.path, "Colors.mkv"));
      await server.scan(admin.accessToken, library.id);
    } else
      await server.library(admin.accessToken, "movies", [], { "Colors.mp4": "sdr-colors.mp4" });
    const { page, app } = desktop;
    await connectDesktop(page, server);
    await page.getByRole("link", { name: "movies", exact: true }).click();
    await page.getByRole("button", { name: "Play Colors", exact: true }).first().click();
    await expect
      .poll(() => page.evaluate(() => window.lumen.player.state()))
      .toMatchObject({ paused: false });
    await page.evaluate(async () => {
      const state = await window.lumen.player.state();
      if (!state) throw new Error("Playback missing");
      await window.lumen.player.pause(state.sessionId, true);
    });
    const mainWindow = await app.browserWindow(page);
    const info = () =>
      page.evaluate(async () => {
        const state = await window.lumen.player.state();
        if (!state) throw new Error("Playback missing");
        return window.lumen.player.info(state.sessionId);
      });
    // Rows are fractions of the picture's height; the color stripes span its lower three quarters.
    const sample = async (row = 0.5) => {
      const bounds = await page.locator(".watch-surface video").boundingBox();
      if (!bounds) throw new Error("Video element missing");
      const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      return mainWindow.evaluate(
        async (window, { bounds, viewport, row }) => {
          const capture = await window.webContents.capturePage();
          const size = capture.getSize();
          const pixels = capture.toBitmap();
          const scaleX = size.width / viewport.width,
            scaleY = size.height / viewport.height;
          const videoWidth = Math.min(bounds.width, (bounds.height * 16) / 9);
          const videoHeight = (videoWidth * 9) / 16;
          const left = bounds.x + (bounds.width - videoWidth) / 2;
          const top = bounds.y + (bounds.height - videoHeight) / 2;
          const y = Math.floor((top + videoHeight * row) * scaleY);
          return Array.from({ length: 10 }, (_, index) => {
            const x = Math.floor((left + ((index + 0.5) * videoWidth) / 10) * scaleX);
            const offset = (y * size.width + x) * 4;
            return [pixels[offset + 2], pixels[offset + 1], pixels[offset]];
          });
        },
        { bounds, viewport, row },
      );
    };
    try {
      if (range === "HDR10") {
        expect(await info()).toMatchObject({
          processing: { method: "local-encode", video: "h264", audio: "none" },
          inputVideo: {
            pixelFormat: "yuv420p10le",
            colourPrimaries: "bt2020",
            colourTransfer: "pq",
          },
          pixelFormat: "yuv420p",
          colourPrimaries: "bt709",
          colourTransfer: "iec61966-2-1",
          avSyncSeconds: null,
          estimatedAvSyncSeconds: null,
        });
        const levels = (await sample()).map((pixel) => pixel[1] ?? -1);
        expect(levels[0]).toBeLessThan(5);
        // The darker PQ strips need to stay distinct without clipping the highlights.
        expect(levels[2]).toBeGreaterThanOrEqual(10);
        expect(levels[4]).toBeGreaterThanOrEqual(25);
        expect(levels[4]).toBeLessThanOrEqual(43);
        expect(levels[8]).toBeGreaterThanOrEqual(80);
        expect(levels[9]).toBeGreaterThanOrEqual(185);
        expect(levels[9]).toBeLessThan(249);
      } else
        await expect
          .poll(
            async () => {
              const actual = await sample();
              return Math.max(
                ...sdr.flatMap((color, index) =>
                  color.map((value, channel) =>
                    Math.abs((actual[index]?.[channel] ?? -255) - value),
                  ),
                ),
              );
            },
            { message: "Captured SDR colors must match the source within four code values" },
          )
          .toBeLessThanOrEqual(4);
      const shade = (pixel: (number | undefined)[] | undefined) =>
        pixel?.every((value) => (value ?? 0) > 250)
          ? "white"
          : pixel?.every((value) => (value ?? 255) < 5)
            ? "black"
            : pixel;
      expect(
        { top: shade((await sample(0.125))[0]), bottom: shade((await sample(0.875))[0]) },
        "The white band must be at the top of the picture",
      ).toEqual({ top: "white", bottom: "black" });
      const enabled = await page.evaluate(() => window.lumen.superResolution.enabled());
      if (enabled === null) {
        await expect(
          page.evaluate(() => window.lumen.superResolution.setEnabled(true)),
        ).rejects.toThrow(/cannot upscale/);
      } else expect(enabled).toBe(false);
      // Exercise the same compositor policy through preload IPC on machines without RTX.
      const allow = (value: boolean) =>
        enabled === null
          ? mainWindow.evaluate(
              (window, value) => window.webContents.send("player:allow-super-resolution", value),
              value,
            )
          : page.evaluate((value) => window.lumen.superResolution.setEnabled(value), value);
      const video = page.locator(".watch-surface video");
      const width = await video.evaluate((element: HTMLVideoElement) => {
        element.style.width = `${Math.round(960 / devicePixelRatio)}px`;
        return element.clientWidth * devicePixelRatio;
      });
      const eligible =
        range === "SDR" &&
        (enabled === null ||
          !(await app.evaluate(({ powerMonitor }) => powerMonitor.isOnBatteryPower())));
      await allow(true);
      await expect.poll(info).toMatchObject({
        superResolution: null,
        superResolutionTarget: eligible
          ? { width: Math.round(width), height: Math.round((width * 9) / 16) }
          : null,
      });
      await expect(video).toHaveCSS("mix-blend-mode", eligible ? "normal" : "screen");
      await allow(false);
      await expect.poll(info).toMatchObject({ superResolutionTarget: null });
      await expect(video).toHaveCSS("mix-blend-mode", "screen");
      await video.evaluate((element: HTMLVideoElement) => {
        element.style.width = "100%";
      });
    } finally {
      await testInfo.attach(`${range} color measurements`, {
        body: JSON.stringify({ actual: await sample() }, null, 2),
        contentType: "application/json",
      });
      await testInfo.attach(`${range} color chart`, {
        body: Buffer.from(
          await mainWindow.evaluate(async (window) =>
            (await window.webContents.capturePage()).toPNG().toString("base64"),
          ),
          "base64",
        ),
        contentType: "image/png",
      });
    }
    if (range === "HDR10") {
      await page.keyboard.press("i");
      const stats = page.getByRole("complementary", { name: "Playback info" });
      await expect(playbackInfoValue(stats, "Play method")).toHaveText("Local re-encode");
      await expect(playbackInfoValue(stats, "Output dynamic range")).toHaveText("SDR");
      await expect(playbackInfoValue(stats, "Input dynamic range")).toHaveText("HDR (PQ)");
    }
  });
