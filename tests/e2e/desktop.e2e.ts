import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import {
  closeDesktop,
  connectDesktop,
  desktopPlayerPage,
  expect,
  launchDesktop,
  mainDesktopPage,
  quitDesktop,
  test,
} from "./support/desktop";
import { encode } from "./support/encode";
import { musicLibrary } from "./support/music";
import { latch, NetworkProxy } from "./support/proxy";

test("desktop connects through real IPC, persists its account and window, and never exposes tokens to the renderer", async ({
  server,
  admin,
  desktop,
}) => {
  await server.library(admin.accessToken, "movies", ["Film.mp4"]);
  const { page, app, profile } = desktop;
  await connectDesktop(page, server);
  const accounts = await page.evaluate(() => window.lumen.accounts.list());
  expect(accounts.accounts).toHaveLength(1);
  expect(JSON.stringify(accounts)).not.toContain("accessToken");
  expect(accounts.activeConnectionId).toBeTruthy();
  expect(await page.evaluate(() => JSON.stringify({ localStorage, sessionStorage }))).not.toContain(
    admin.accessToken,
  );
  expect(await page.evaluate(() => window.lumen.library.list())).toHaveLength(1);
  const desktopWindow = await app.browserWindow(page);
  const area = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea);
  const size = {
    width: Math.max(1024, Math.min(1100, area.width)),
    height: Math.max(680, Math.min(750, area.height)),
  };
  await desktopWindow.evaluate((window, bounds) => window.setBounds(bounds), {
    x: area.x,
    y: area.y,
    ...size,
  });
  await expect
    .poll(async () =>
      JSON.parse(
        await readFile(join(profile, "main-window-state.json"), "utf8").catch(() => "null"),
      ),
    )
    .toMatchObject({ bounds: size });
  await quitDesktop(app);
  const reopened = await launchDesktop(profile);
  try {
    const restored = await mainDesktopPage(reopened);
    await expect(restored.getByRole("navigation", { name: "Primary" })).toBeVisible();
    expect(await restored.evaluate(() => window.lumen.accounts.list())).toMatchObject({
      activeConnectionId: accounts.activeConnectionId,
    });
    const desktopWindow = await reopened.browserWindow(restored);
    expect(await desktopWindow.evaluate((window) => window.getBounds())).toMatchObject(size);
  } finally {
    await closeDesktop(reopened);
  }
});

test("reconnecting to an unresponsive last server can be cancelled and retried cleanly", async ({
  server,
  admin,
  desktop,
}) => {
  await server.library(admin.accessToken, "movies", ["Film.mp4"]);
  const proxy = await new NetworkProxy(server.origin).start();
  const { page, app, profile } = desktop;
  const firstHold = latch();
  const firstSeen = latch();
  const secondHold = latch();
  const secondSeen = latch();
  let blockedRequests = 0;
  let abortedRequests = 0;
  try {
    await connectDesktop(page, proxy);
    await quitDesktop(app);
    proxy.intercept = async (request, response) => {
      if (request.url !== "/api/v1/server") return false;
      blockedRequests += 1;
      const index = blockedRequests;
      response.on("close", () => {
        if (!response.writableEnded) abortedRequests += 1;
      });
      if (index === 1) {
        firstSeen.release();
        await firstHold.promise;
        return false;
      }
      if (index === 2) {
        secondSeen.release();
        await secondHold.promise;
        return false;
      }
      return false;
    };
    const reopened = await launchDesktop(profile);
    try {
      const reconnecting = await mainDesktopPage(reopened);
      await firstSeen.promise;
      await expect(reconnecting.getByRole("heading", { name: "Reconnecting…" })).toBeVisible();
      await expect(reconnecting.getByText(new URL(proxy.origin).host)).toBeVisible();
      await reconnecting.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(reconnecting.getByRole("heading", { name: "Choose a server" })).toBeVisible();
      await expect(reconnecting.getByRole("alert")).toHaveCount(0);
      await expect(reconnecting.getByRole("button", { name: "Back" })).toHaveCount(0);
      await expect(reconnecting.getByText("Current", { exact: true })).toHaveCount(0);
      // Cancelling aborts the real in-flight HTTP request and never adopts a late response.
      await expect.poll(() => abortedRequests).toBe(1);
      firstHold.release();
      await expect(reconnecting.evaluate(() => window.lumen.library.list())).rejects.toThrow();
      await expect(reconnecting.getByRole("heading", { name: "Choose a server" })).toBeVisible();

      // Clicking a saved server that stalls can also be cancelled inline.
      await reconnecting.locator(".server-row-open").first().click();
      await secondSeen.promise;
      await expect(reconnecting.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
      await reconnecting.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(reconnecting.locator(".server-row-open").first()).toBeEnabled();
      await expect.poll(() => abortedRequests).toBe(2);
      secondHold.release();

      // Once the server answers again, reconnecting from the list opens the workspace cleanly.
      proxy.intercept = async () => false;
      await reconnecting.locator(".server-row-open").first().click();
      await expect(reconnecting.getByRole("navigation", { name: "Primary" })).toBeVisible();
      await expect(reconnecting.getByRole("link", { name: "movies", exact: true })).toBeVisible();
    } finally {
      await closeDesktop(reopened);
    }
  } finally {
    firstHold.release();
    secondHold.release();
    await proxy.close();
  }
});

test("native media decodes, seeks, changes volume and audio, survives replacement and releases playback on stop", async ({
  server,
  admin,
  desktop,
}) => {
  const library = await server.library(admin.accessToken, "movies", ["Film.mp4", "Other.mp4"]);
  const { page, app } = desktop;
  await connectDesktop(page, server);
  await page.getByRole("link", { name: "movies", exact: true }).click();
  await page.getByRole("button", { name: "Play Film", exact: true }).first().click({ force: true });
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ paused: false });
  const state = await page.evaluate(() => window.lumen.player.state());
  expect(state).not.toBeNull();
  const sessionId = state?.sessionId ?? "";
  await page.evaluate((sessionId) => window.lumen.player.pause(sessionId, true), sessionId);
  await page.evaluate((sessionId) => window.lumen.player.seek(sessionId, 5), sessionId);
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ paused: true, positionSeconds: 5 });
  // Frame steps move one frame of the 24 fps fixture each way and leave playback paused.
  const position = async () =>
    (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds;
  for (const [step, expected] of [
    [1, 5 + 1 / 24],
    [1, 5 + 2 / 24],
    [-1, 5 + 1 / 24],
  ] as const) {
    await page.evaluate(({ sessionId, step }) => window.lumen.player.frameStep(sessionId, step), {
      sessionId,
      step,
    });
    await expect.poll(position).toBeCloseTo(expected, 3);
  }
  expect(await page.evaluate(() => window.lumen.player.state())).toMatchObject({ paused: true });
  await page.evaluate((sessionId) => window.lumen.player.volume(sessionId, 35, false), sessionId);
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ volume: 35, muted: false });
  const info = await page.evaluate((sessionId) => window.lumen.player.info(sessionId), sessionId);
  expect(info).toMatchObject({
    sessionId,
    player: expect.stringContaining("mpv"),
    delivery: { kind: "original", fromDevice: false },
    protocol: "http",
    videoSize: { width: 640, height: 360 },
    pixelFormat: expect.any(String),
    // Upscaling is off until the viewer turns it on, where the GPU can do it at all.
    superResolution: null,
    sync: null,
  });
  expect(info.decoding).not.toBeNull();
  expect(info.frameRate).toBeGreaterThan(0);
  await page.evaluate(
    (sessionId) => window.lumen.player.audioOutput(sessionId, "stereo"),
    sessionId,
  );
  const audio = state?.streams.find((stream) => stream.kind === "audio");
  expect(audio).toBeDefined();
  await page.evaluate(
    ({ sessionId, streamId }) => window.lumen.player.selectAudio(sessionId, streamId),
    { sessionId, streamId: audio?.id ?? "" },
  );
  const other = (await server.items(admin.accessToken, library.id)).find(
    (item) => item.title === "Other",
  );
  await page.evaluate((itemId) => window.lumen.player.start(itemId), other?.id ?? "");
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ itemId: other?.id });
  // The replacement plays in the film's MPV, and the film's session still closes where it was left.
  const replacement = await page.evaluate(() => window.lumen.player.timeline());
  expect(replacement.find((event) => event.kind === "player_ready")?.fields).toEqual({
    reused: true,
  });
  await expect
    .poll(() =>
      server
        .api(`/playback/sessions/${sessionId}/heartbeat`, {
          token: admin.accessToken,
          status: 409,
          body: { state: "paused", activeTrackId: state?.itemId, errorCode: null },
        })
        .then(
          () => true,
          () => false,
        ),
    )
    .toBe(true);
  expect(await server.api(`/items/${state?.itemId}`, { token: admin.accessToken })).toMatchObject({
    watchState: { positionSeconds: 5 },
  });
  // An item that cannot start lets the kept MPV go, so the next one starts a fresh player.
  await expect(page.evaluate(() => window.lumen.player.start("missing"))).rejects.toThrow();
  expect(await page.evaluate(() => window.lumen.player.state())).toBeNull();
  await page.evaluate((itemId) => window.lumen.player.start(itemId), other?.id ?? "");
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ itemId: other?.id, paused: false });
  const restarted = await page.evaluate(() => window.lumen.player.timeline());
  expect(restarted.find((event) => event.kind === "player_ready")?.fields).toEqual({
    reused: false,
  });
  await expect(
    page.evaluate((sessionId) => window.lumen.player.seek(sessionId, 2), sessionId),
  ).rejects.toThrow();
  await page.evaluate(() => window.lumen.player.stop());
  await expect.poll(() => page.evaluate(() => window.lumen.player.state())).toBeNull();
  expect((await app.windows()).length).toBeGreaterThanOrEqual(1);
});

test("quick seeks forward never report a position behind the last one", async ({
  server,
  admin,
  desktop,
}) => {
  const library = await server.library(admin.accessToken, "movies", []);
  const file = join(library.path, "Film.mp4");
  await encode(
    [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24"],
      ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "600"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-movflags", "+faststart"],
    ],
    file,
  );
  await server.scan(admin.accessToken, library.id);
  // Minutes 4 to 6 lie past what playback fetches ahead from the start and before the index the
  // desktop reads from the end, so a seek there waits until the bytes are let through.
  const { size } = await stat(file);
  const held = { start: (size * 240) / 600, end: (size * 380) / 600 };
  const media = latch();
  const proxy = await new NetworkProxy(server.origin).start();
  proxy.intercept = async (request) => {
    const range = /^bytes=(\d+)-(\d*)$/u.exec(request.headers.range ?? "");
    if (
      request.url?.startsWith("/api/v1/media/") &&
      range !== null &&
      Number(range[1]) < held.end &&
      (range[2] === "" || Number(range[2]) >= held.start)
    )
      await media.promise;
    return false;
  };
  try {
    const { page } = desktop;
    await connectDesktop(page, proxy);
    await page.getByRole("link", { name: "movies", exact: true }).click();
    await page
      .getByRole("button", { name: "Play Film", exact: true })
      .first()
      .click({ force: true });
    await expect
      .poll(() => page.evaluate(() => window.lumen.player.state()))
      .toMatchObject({ paused: false });
    const sessionId = (await page.evaluate(() => window.lumen.player.state()))?.sessionId ?? "";
    const published = await page.evaluateHandle(() => {
      const positions: number[] = [];
      window.lumen.player.onState((state) => {
        if (state !== null) positions.push(state.positionSeconds);
      });
      return positions;
    });
    const count = () => published.evaluate((positions) => positions.length);
    // MPV answers a seek at once but starts it only once the seek before it shows a frame, which
    // waits on the held bytes, or 0.3 s later. Meanwhile it reports the earlier seek's position.
    for (const target of [260, 300, 340]) {
      for (const at of [target, target + 10])
        await page.evaluate(({ id, at }) => window.lumen.player.seek(id, at), {
          id: sessionId,
          at,
        });
      const sought = await count();
      await expect.poll(count).toBeGreaterThan(sought + 1);
    }
    media.release();
    await expect
      .poll(() => published.evaluate((positions) => positions.at(-1) ?? 0))
      .toBeGreaterThan(350.5);
    const positions = await published.evaluate((all) => all);
    expect(positions.filter((position, index) => position < (positions[index - 1] ?? 0))).toEqual(
      [],
    );
  } finally {
    media.release();
    await proxy.close();
  }
});

test("near the end of an episode, the next one's start is held in memory and plays from there", async ({
  server,
  admin,
  desktop,
}) => {
  // The released server a desktop release is checked against may predate preloading.
  const info = await server.api<{ capabilities?: Record<string, boolean> }>("/server");
  test.skip(info.capabilities?.preload !== true, "The server predates preloading");
  const token = admin.accessToken;
  const library = await server.library(
    token,
    "shows",
    ["Show/Season 1/Show S01E01.mp4", "Show/Season 1/Show S01E02.mp4"],
    { "Show/Season 1/Show S01E01-thumb.png": "still.png" },
  );
  const children = async (id: string | undefined) =>
    (await server.api<{ items: { id: string }[] }>(`/items/${id}/children`, { token })).items;
  const [show] = await server.items(token, library.id);
  const [season] = await children(show?.id);
  const [first, second] = await children(season?.id);
  const { page } = desktop;
  await connectDesktop(page, server);
  await page.evaluate((route) => {
    location.hash = route;
  }, `/show/${show?.id}`);
  await page
    .getByRole("button", { name: /^Play (Show S01E01|Episode 1)$/ })
    .first()
    .click({ force: true });
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ itemId: first?.id, paused: false });
  // The episode's still gives way once MPV has a frame of the episode to show.
  await expect((await desktopPlayerPage(desktop.app)).locator(".media-player-artwork")).toHaveCount(
    0,
  );
  const state = await page.evaluate(() => window.lumen.player.state());
  const sessionId = state?.sessionId ?? "";
  await page.evaluate((id) => window.lumen.player.pause(id, true), sessionId);
  // Past the share of an episode that counts as watched, the player asks for the next one.
  await page.evaluate(({ id, at }) => window.lumen.player.seek(id, at), {
    id: sessionId,
    at: Math.floor((state?.durationSeconds ?? 0) * 0.95),
  });
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.lumen.player.timeline())).find(
          (event) => event.kind === "preload_finished",
        )?.fields,
      { timeout: 15_000 },
    )
    .toEqual({ bytes: expect.any(Number), failed: false });
  await page.evaluate((itemId) => window.lumen.player.start(itemId), second?.id ?? "");
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ itemId: second?.id, paused: false });
  const adopted = (await page.evaluate(() => window.lumen.player.timeline())).find(
    (event) => event.kind === "preload_adopted",
  );
  expect(adopted?.fields.bytes).toBeGreaterThan(0);
  await page.evaluate(() => window.lumen.player.stop());
});

test("native playback prevents display sleep across fullscreen and releases it when inactive", async ({
  server,
  admin,
  desktop,
}) => {
  await server.library(admin.accessToken, "movies", ["Film.mp4"]);
  const { page, app } = desktop;
  const blockers = await app.evaluateHandle(({ powerSaveBlocker }) => {
    const requests: { id: number; type: string }[] = [];
    const start = powerSaveBlocker.start.bind(powerSaveBlocker);
    powerSaveBlocker.start = (type) => {
      const id = start(type);
      requests.push({ id, type });
      return id;
    };
    return {
      active: () => requests.filter(({ id }) => powerSaveBlocker.isStarted(id)),
      count: () => requests.length,
    };
  });
  const active = () => blockers.evaluate((observer) => observer.active());
  await connectDesktop(page, server);
  expect(await active()).toEqual([]);
  await page.getByRole("link", { name: "movies", exact: true }).click();
  await page.getByRole("button", { name: "Play Film", exact: true }).first().click({ force: true });
  await expect.poll(active).toEqual([{ id: expect.any(Number), type: "prevent-display-sleep" }]);
  const initial = await active();
  for (const full of [true, false, true]) {
    await page.evaluate((enabled) => window.lumen.player.fullscreen(enabled), full);
    await expect.poll(() => page.evaluate(() => window.lumen.player.fullscreenState())).toBe(full);
    expect(await active()).toEqual(initial);
  }
  expect(await blockers.evaluate((observer) => observer.count())).toBe(1);
  const state = await page.evaluate(() => window.lumen.player.state());
  const sessionId = state?.sessionId ?? "";
  await page.evaluate((id) => window.lumen.player.pause(id, true), sessionId);
  expect(await active()).toEqual([]);
  await page.evaluate((id) => window.lumen.player.pause(id, false), sessionId);
  await expect.poll(active).toHaveLength(1);
  await page.evaluate((id) => window.lumen.player.seek(id, 10_000), sessionId);
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()))
    .toMatchObject({ ended: true });
  await expect.poll(active).toEqual([]);
  await page.evaluate((itemId) => window.lumen.player.start(itemId), state?.itemId ?? "");
  await expect.poll(active).toHaveLength(1);
  await page.evaluate(() => window.lumen.player.stop());
  expect(await active()).toEqual([]);
  await blockers.dispose();
});

test("cancelling a server response while the player reads it keeps the desktop running", async ({
  desktop,
}) => {
  // Media fetches go through Chromium's fetch, whose body Node adapts to a web stream. Node before
  // 24.22 throws an uncaught error when that body is cancelled with a read pending (nodejs#62773).
  const body = Buffer.alloc(8 * 1024 * 1024);
  const media = createServer((_request, response) => {
    response.writeHead(206, { "content-length": String(body.length) });
    response.end(body);
  });
  await new Promise<void>((resolve) => media.listen(0, "127.0.0.1", resolve));
  const address = media.address();
  if (address === null || typeof address === "string") throw new Error("No address");
  try {
    const cancelled = await desktop.app.evaluate(async ({ session }, url) => {
      let cancelled = 0;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const controller = new AbortController();
        const response = await session.defaultSession.fetch(url, {
          credentials: "omit",
          cache: "no-store",
          signal: controller.signal,
        });
        const reader = response.body?.getReader();
        if (reader === undefined) throw new Error("No body");
        await reader.read();
        // Electron's own response stream, which Node adapted: wait until it holds bytes unread.
        const incoming = (response as Response & { __original_resp: { readableLength: number } })
          .__original_resp;
        while (incoming.readableLength === 0) await new Promise((resolve) => setImmediate(resolve));
        // A seek aborts the fetch: the body is cancelled while the next read is still pending.
        const pending = reader.read().catch(() => undefined);
        await reader.cancel().catch(() => undefined);
        controller.abort();
        await pending;
        cancelled += 1;
      }
      return cancelled;
    }, `http://127.0.0.1:${address.port}/`);
    expect(cancelled).toBe(20);
    expect(await desktop.app.evaluate(({ app }) => app.isReady())).toBe(true);
  } finally {
    media.closeAllConnections();
    await new Promise<void>((resolve) => media.close(() => resolve()));
  }
});

test("MPV plays music without a video surface and hands off to video", async ({
  server,
  admin,
  desktop,
}) => {
  const library = await musicLibrary(server, admin.accessToken);
  await server.library(admin.accessToken, "movies", ["Film.mp4"]);
  const { page } = desktop;
  await connectDesktop(page, server);
  const album = await page.evaluate(
    (libraryId) => window.lumen.library.music({ libraryId, view: "albums" }),
    library.id,
  );
  await page.getByRole("link", { name: "music", exact: true }).click();
  if (album) {
    await page.getByRole("link", { name: "Daylight", exact: true }).click();
    await page.getByRole("button", { name: "Play album" }).click();
  } else {
    await page
      .getByRole("button", { name: "Play Slow Motion", exact: true })
      .click({ force: true });
  }
  const state = () => page.evaluate(() => window.lumen.player.state());
  await expect.poll(async () => (await state())?.positionSeconds ?? 0).toBeGreaterThan(0);
  if (album) {
    const first = (await state())?.sessionId;
    await page.getByRole("button", { name: "Next track" }).click();
    await expect
      .poll(async () => {
        const player = await state();
        return player && player.sessionId !== first && player.positionSeconds > 0;
      })
      .toBe(true);
    const second = (await state())?.sessionId;
    await page.evaluate((id) => window.lumen.player.seek(id, 10_000), second ?? "");
    await expect(
      page.getByRole("region", { name: "Music player" }).getByText("Coastline"),
    ).toBeVisible();
    await expect.poll(async () => (await state())?.positionSeconds ?? 0).toBeGreaterThan(0);
  }
  const session = (await state())?.sessionId;
  await page.getByRole("link", { name: "movies", exact: true }).click();
  await expect(page.getByRole("button", { name: "Pause track" })).toBeVisible();
  expect((await state())?.sessionId).toBe(session);
  await page.getByRole("button", { name: "Play Film", exact: true }).first().click({ force: true });
  await expect
    .poll(async () => {
      const player = await state();
      return player && player.sessionId !== session && player.positionSeconds > 0;
    })
    .toBe(true);
  await expect(page.getByRole("region", { name: "Music player" })).toHaveCount(0);
});
