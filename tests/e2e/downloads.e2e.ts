import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ElectronApplication, Page } from "@playwright/test";
import type { DownloadEntry, DownloadState } from "../../packages/contracts/src/downloads";
import { openSettings } from "./support/browser";
import {
  closeDesktop,
  connectDesktop,
  desktopPlayerPage,
  expect,
  launchDesktop,
  mainDesktopPage,
  test,
} from "./support/desktop";
import { encode } from "./support/encode";
import { NetworkProxy } from "./support/proxy";
import { password, repository, type Server } from "./support/server";

// Small chunks and segments make a few megabytes span many of each.
const CHUNK = 64 * 1024;
const SEGMENT = 256 * 1024;
const diskFile = join(tmpdir(), `lumen-e2e-disk-${randomUUID()}.json`);
test.use({
  desktopEnvironment: {
    LUMEN_E2E_MEDIA_CHUNK_BYTES: String(CHUNK),
    LUMEN_E2E_MEDIA_SEGMENT_BYTES: String(SEGMENT),
    LUMEN_E2E_DISK_FILE: diskFile,
  },
});
test.beforeEach(async () => {
  await writeFile(diskFile, JSON.stringify({ totalBytes: 1e12, freeBytes: 5e11 }));
});
test.afterAll(async () => {
  await rm(diskFile, { force: true });
});

// Encoding must not block the event loop: a blocked test reuses keep-alive sockets the server
// has closed meanwhile, and its network proxy stops serving the desktop.
const ffmpeg = (args: string[]) => promisify(execFile)("ffmpeg", args);

/** A 30-second film with its index at the end, as a player finds it in many real files. */
const makeFilm = (path: string, seconds = 30, tone = 440) =>
  encode(
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc=duration=${seconds}:size=640x360:rate=24`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${tone}:duration=${seconds}`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-b:v",
      "800k",
      "-c:a",
      "aac",
    ],
    path,
  );

/**
 * Ten minutes of tiny frames: the index at its end is as large as a feature episode's, so the
 * player is still reading it after it has left the start of the file. Ten seconds are encoded
 * and repeated by copy, which writes the same index in a fraction of the time.
 */
const makeLargeIndexFilm = async (path: string) => {
  const directory = await mkdtemp(join(tmpdir(), "lumen-e2e-clip-"));
  const clip = join(directory, "clip.mp4");
  try {
    await ffmpeg([
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=10:size=160x90:rate=60",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=10",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-b:v",
      "150k",
      "-c:a",
      "aac",
      "-b:a",
      "32k",
      clip,
    ]);
    await ffmpeg([
      "-v",
      "error",
      "-stream_loop",
      "-1",
      "-i",
      clip,
      "-c",
      "copy",
      "-t",
      "600",
      path,
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const movies = async (server: Server, token: string, titles: readonly string[]) => {
  const library = await server.library(token, "movies", []);
  for (const [index, title] of titles.entries())
    await makeFilm(join(library.path, `${title}.mp4`), 30, 300 + index * 100);
  await server.scan(token, library.id);
  const items = await server.items(token, library.id);
  return {
    library,
    item: (title: string) => {
      const item = items.find((entry) => entry.title === title);
      if (item === undefined) throw new Error(`${title} was not scanned`);
      return { ...item, path: join(library.path, `${title}.mp4`) };
    },
  };
};

const downloads = (page: Page): Promise<DownloadState> =>
  page.evaluate(() => window.lumen.downloads.state());
/** Makes long main-process timers fire a second early, and returns how to undo it. */
const earlyTimers = async (app: ElectronApplication) => {
  // A server release is checked against the released desktop, which predates this fix.
  if (process.env.LUMEN_BROWSER_PRODUCT === "server") return async () => {};
  const setTimer = await app.evaluateHandle(() => setTimeout);
  await app.evaluate(() => {
    const set = setTimeout;
    const early = (...[handler, ms, ...rest]: Parameters<typeof setTimeout>) =>
      set(handler, typeof ms === "number" && ms >= 5_000 ? ms - 1_000 : ms, ...rest);
    globalThis.setTimeout = early as typeof setTimeout;
  });
  return async () => {
    await app.evaluate((_electron, set) => {
      globalThis.setTimeout = set;
    }, setTimer);
    await setTimer.dispose();
  };
};

/** The released server a desktop release is checked against may predate downloads. */
const requireDownloads = async (server: Server) => {
  const info = await server.api<{ capabilities?: Record<string, boolean> }>("/server");
  test.skip(info.capabilities?.downloads !== true, "The server predates downloads");
};

const entryFor = async (page: Page, itemId: string): Promise<DownloadEntry | undefined> =>
  (await downloads(page)).entries.find((entry) => entry.itemId === itemId);

/** Every directory holding a file's bytes, and the bytes they hold, in order. */
const heldFiles = async (profile: string) => {
  const root = join(profile, "media");
  const found: { directory: string; bytes: Buffer }[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    const segments = entries
      .filter((entry) => entry.isFile() && entry.name.startsWith("seg-"))
      .map((entry) => entry.name)
      .sort();
    if (entries.some((entry) => entry.name === "index.json")) {
      // The desktop may delete this file while it is walked; one that vanishes is not held.
      const bytes = await Promise.all(segments.map((name) => readFile(join(directory, name))))
        .then((parts) => Buffer.concat(parts))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      if (bytes === null) return;
      found.push({ directory, bytes });
    }
    for (const entry of entries) if (entry.isDirectory()) await walk(join(directory, entry.name));
  };
  await walk(root);
  return found;
};

/**
 * Every chunk a file's index records as held, with the bytes stored for it. Segment files can
 * have gaps; only what the index marks is ever served.
 */
const heldChunks = async (profile: string) => {
  const found: { offset: number; bytes: Buffer }[] = [];
  for (const { directory } of await heldFiles(profile)) {
    const index = JSON.parse(await readFile(join(directory, "index.json"), "utf8")) as {
      chunks: string;
      spec: { sizeBytes: number };
    };
    const bits = Buffer.from(index.chunks, "base64");
    for (let chunk = 0; chunk * CHUNK < index.spec.sizeBytes; chunk += 1) {
      if (((bits[chunk >> 3] ?? 0) & (1 << (chunk & 7))) === 0) continue;
      const offset = chunk * CHUNK;
      const segment = Math.floor(offset / SEGMENT);
      const stored = await readFile(join(directory, `seg-${String(segment).padStart(6, "0")}.bin`));
      const within = offset - segment * SEGMENT;
      const length = Math.min(CHUNK, index.spec.sizeBytes - offset);
      found.push({ offset, bytes: stored.subarray(within, within + length) });
    }
  }
  return found;
};

const playFromDownloads = async (page: Page, title: string) => {
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("link", { name: "Downloads" })
    .click();
  await page.getByRole("button", { name: `Play ${title}`, exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.lumen.player.state()), { timeout: 30_000 })
    .toMatchObject({ paused: false });
};

const go = (page: Page, route: string) =>
  page.evaluate((route) => {
    location.hash = route;
  }, route);

const leavePlayer = async (page: Page) => {
  await page.evaluate(() => window.lumen.player.stop());
  await page.goBack();
  await expect.poll(() => page.evaluate(() => window.lumen.player.state())).toBeNull();
};

/** One media request through the proxy: where its range starts and how much has gone out. */
interface Transfer {
  readonly start: number;
  written: number;
}

/**
 * Media passes through only up to an allowance of bytes the test raises, so a download can be
 * held part way without depending on timing.
 */
const meter = (proxy: NetworkProxy, upstream: () => string) => {
  const waiting = new Set<() => void>();
  const active = new Set<ServerResponse>();
  const wakeAll = () => {
    for (const wake of waiting) wake();
    waiting.clear();
  };
  const control = {
    get active() {
      return active.size;
    },
    sent: 0,
    allowance: Number.POSITIVE_INFINITY,
    ranges: [] as number[],
    /** Answers media requests as an overloaded server would. */
    failing: false,
    /** Holds back media for transfers it matches until it no longer does. */
    blocked: (_path: string, _transfer: Transfer): boolean => false,
    allow(bytes: number) {
      control.allowance = Math.floor(bytes);
      wakeAll();
    },
    block(predicate: (path: string, transfer: Transfer) => boolean) {
      control.blocked = predicate;
      wakeAll();
    },
    /** Cuts every media transfer in progress, as a dropped connection does. */
    breakAll() {
      for (const response of active) response.destroy();
    },
  };
  proxy.intercept = async (request: IncomingMessage, response: ServerResponse) => {
    if (!request.url?.startsWith("/api/v1/media/")) return false;
    const path = request.url;
    if (control.failing) {
      response.writeHead(503).end();
      return true;
    }
    active.add(response);
    response.on("close", () => active.delete(response));
    const transfer: Transfer = {
      start: Number(/bytes=(\d+)-/u.exec(request.headers.range ?? "")?.[1] ?? 0),
      written: 0,
    };
    control.ranges.push(transfer.start);
    const abort = new AbortController();
    response.on("close", () => abort.abort());
    try {
      const remote = await fetch(new URL(request.url, upstream()), {
        headers: {
          authorization: request.headers.authorization ?? "",
          ...(request.headers.range === undefined ? {} : { range: request.headers.range }),
        },
        signal: abort.signal,
      });
      response.writeHead(remote.status, Object.fromEntries(remote.headers));
      const reader = remote.body?.getReader();
      for (;;) {
        const chunk = await reader?.read();
        if (chunk === undefined || chunk.done) break;
        for (let offset = 0; offset < chunk.value.length; ) {
          while (
            (control.sent >= control.allowance || control.blocked(path, transfer)) &&
            !response.destroyed
          )
            await new Promise<void>((resolve) => {
              waiting.add(resolve);
              response.once("close", () => resolve());
            });
          if (response.destroyed) return true;
          const piece = chunk.value.subarray(
            offset,
            offset + Math.min(16 * 1024, control.allowance - control.sent),
          );
          response.write(piece);
          control.sent += piece.length;
          transfer.written += piece.length;
          offset += piece.length;
        }
      }
      response.end();
    } catch {
      response.destroy();
    }
    return true;
  };
  return control;
};

test("a download keeps the exact file, plays with the server gone, and saves that progress when it returns", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const { item } = await movies(server, admin.accessToken, ["Film", "Other"]);
  const film = item("Film");
  const other = item("Other");
  let proxy = await new NetworkProxy(server.origin).start();
  const network = meter(proxy, () => server.origin);
  const port = Number(new URL(proxy.origin).port);
  const { page, profile } = desktop;
  await connectDesktop(page, proxy);
  await go(page, `/item/${film.id}`);
  network.allow(0);
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect.poll(() => network.active).toBe(1);
  if (process.env.LUMEN_BROWSER_PRODUCT !== "server") {
    const settings = await openSettings(page, "Downloads");
    const aggressive = settings.getByRole("switch", { name: /Aggressive downloads/ });
    await expect(aggressive).not.toBeChecked();
    await aggressive.click();
    expect((await downloads(page)).settings.aggressiveDownloads).toBe(false);
    await settings.getByRole("button", { name: "Save download settings" }).click();
    await expect.poll(() => network.active).toBe(4);
    await expect(aggressive).toBeChecked();
    const entry = await entryFor(page, film.id);
    await page.evaluate((id) => window.lumen.downloads.pause(id), entry?.id ?? "");
    await expect.poll(() => network.active).toBe(0);
    await page.evaluate((id) => window.lumen.downloads.resume(id), entry?.id ?? "");
    await expect.poll(() => network.active).toBe(4);
    await page.keyboard.press("Escape");
  }
  network.allow(Number.POSITIVE_INFINITY);
  await expect
    .poll(async () => (await entryFor(page, film.id))?.status, { timeout: 60_000 })
    .toBe("completed");
  await expect(page.getByRole("button", { name: /^Downloaded\. Download options/ })).toBeVisible();
  const [held] = await heldFiles(profile);
  expect(held?.bytes.equals(await readFile(film.path))).toBe(true);
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("link", { name: "Downloads" })
    .click();
  await expect(page.getByRole("listitem", { name: "Film" })).toContainText("Downloaded");
  expect(network.sent).toBe(held?.bytes.length);
  if (process.env.LUMEN_BROWSER_PRODUCT !== "server") {
    const settings = await openSettings(page, "Downloads");
    await settings.getByRole("switch", { name: /Aggressive downloads/ }).click();
    await settings.getByRole("button", { name: "Save download settings" }).click();
    await expect.poll(async () => (await downloads(page)).settings.aggressiveDownloads).toBe(false);
    await page.keyboard.press("Escape");
  }
  // A second download is part way when the server goes.
  const otherSize = (await readFile(other.path)).length;
  network.allow(network.sent + otherSize * 0.3);
  await page.evaluate((itemId) => window.lumen.downloads.add([itemId]), other.id);
  await expect
    .poll(async () => (await entryFor(page, other.id))?.downloadedBytes ?? 0, {
      timeout: 30_000,
    })
    .toBeGreaterThan(otherSize * 0.15);

  // The server goes away entirely, and the app starts without it.
  await closeDesktop(desktop.app);
  await proxy.close();
  const reopened = await launchDesktop(profile, false, {
    LUMEN_E2E_MEDIA_CHUNK_BYTES: String(CHUNK),
    LUMEN_E2E_MEDIA_SEGMENT_BYTES: String(SEGMENT),
    LUMEN_E2E_DISK_FILE: diskFile,
  });
  try {
    const offline = await mainDesktopPage(reopened);
    await expect(offline.getByRole("status").filter({ hasText: "Can’t reach" })).toBeVisible({
      timeout: 30_000,
    });
    await expect(offline.getByRole("listitem", { name: "Film" })).toBeVisible();
    await expect(offline.getByRole("listitem", { name: "Other" })).toContainText(
      "Waiting for the server",
    );
    // Its file's index, at the end, is not on the device yet: it cannot start, and says why
    // instead of waiting for a server that is not there.
    await offline.getByRole("button", { name: "Play Other", exact: true }).click();
    await expect(
      (await desktopPlayerPage(reopened)).getByText("This part of the media is not on this device"),
    ).toBeVisible({ timeout: 30_000 });
    expect(await offline.evaluate(() => window.lumen.player.state())).toBeNull();
    await go(offline, "/downloads");
    await playFromDownloads(offline, "Film");
    await expect
      .poll(
        async () => (await offline.evaluate(() => window.lumen.player.state()))?.positionSeconds,
      )
      .toBeGreaterThan(1);
    const state = await offline.evaluate(() => window.lumen.player.state());
    // Finishing saves the completed item for the next time the server is reachable.
    await offline.evaluate(
      (sessionId) => window.lumen.player.pause(sessionId, true),
      state?.sessionId ?? "",
    );
    await offline.evaluate(
      (sessionId) => window.lumen.player.pause(sessionId, false),
      state?.sessionId ?? "",
    );
    await offline.evaluate(
      ({ sessionId, position }) => window.lumen.player.seek(sessionId, position),
      { sessionId: state?.sessionId ?? "", position: (state?.durationSeconds ?? 30) - 1 },
    );
    await expect
      .poll(() => offline.evaluate(() => window.lumen.player.state()), { timeout: 20_000 })
      .toMatchObject({ ended: true });
    await expect
      .poll(async () => (await entryFor(offline, film.id))?.watchedAtMs ?? null)
      .not.toBeNull();
    await leavePlayer(offline);

    // Only the new desktop can protect an unsynced completion from a brief offline replay.
    if (process.env.LUMEN_BROWSER_PRODUCT !== "server") {
      await playFromDownloads(offline, "Film");
      await offline.evaluate(async () => {
        const replay = await window.lumen.player.state();
        if (!replay) throw new Error("No replay");
        await window.lumen.player.pause(replay.sessionId, true);
        await window.lumen.player.seek(replay.sessionId, 2);
      });
      await leavePlayer(offline);
    }

    // The server is back where the app left it: the progress made offline reaches it.
    proxy = await new NetworkProxy(server.origin).start(port);
    expect(
      (
        await server.api<{ watchState: { completed: boolean } | null }>(`/items/${film.id}`, {
          token: admin.accessToken,
        })
      ).watchState?.completed ?? false,
    ).toBe(false);
    await offline.getByRole("button", { name: "Try again" }).click();
    await expect(offline.getByRole("status").filter({ hasText: "Can’t reach" })).toBeHidden();
    await expect
      .poll(
        async () =>
          (
            await server.api<{ watchState: { completed: boolean } | null }>(`/items/${film.id}`, {
              token: admin.accessToken,
            })
          ).watchState?.completed,
      )
      .toBe(true);
    // Back online, the partial download carries on.
    await expect
      .poll(async () => (await entryFor(offline, other.id))?.status, { timeout: 60_000 })
      .toBe("completed");
  } finally {
    await closeDesktop(reopened);
    // The proxy may already be down: it is closed on purpose while the app is offline.
    await proxy.close().catch(() => undefined);
  }
});

test("completed MPEG video, MXF, RealMedia and AAC downloads play offline", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const library = await server.library(admin.accessToken, "movies", []);
  const films = [
    ["Elementary.m2v", "mpeg2video", "mpeg2video"],
    ["Broadcast.mxf", "mpeg2video", "mxf"],
    ["Real.rm", "rv10", "rm"],
    ["Variable.rmvb", "rv20", "rm"],
  ] as const;
  for (const [file, codec, format] of films)
    await encode(
      [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=duration=6:size=320x240:rate=25"],
        ...["-c:v", codec, "-b:v", "600k", "-f", format],
      ],
      join(library.path, file),
    );
  await encode(
    ["-v", "error", "-f", "lavfi", "-i", "sine=duration=6", "-c:a", "aac"],
    join(library.path, "Wave.aac"),
  );
  await server.scan(admin.accessToken, library.id);
  const items = await server.items(admin.accessToken, library.id);
  expect(items).toHaveLength(films.length + 1);
  const { page } = desktop;
  await connectDesktop(page, server);
  await page.evaluate(
    (ids) => window.lumen.downloads.add(ids),
    items.map((item) => item.id),
  );
  for (const item of items)
    await expect.poll(async () => (await entryFor(page, item.id))?.status).toBe("completed");

  await server.stop();
  for (const item of items) {
    await playFromDownloads(page, item.title);
    await expect
      .poll(async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds)
      .toBeGreaterThan(0.5);
    await leavePlayer(page);
  }
});

test("playback crosses from downloaded parts into missing ones and keeps the download going", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const { item } = await movies(server, admin.accessToken, ["Film"]);
  const film = item("Film");
  const size = (await readFile(film.path)).length;
  const proxy = await new NetworkProxy(server.origin).start();
  const network = meter(proxy, () => server.origin);
  // A few seconds of the film, still several chunks, so playback soon reaches what is missing.
  network.allow(size * 0.12);
  const { page, profile } = desktop;
  try {
    await connectDesktop(page, proxy);
    await page.evaluate((itemId) => window.lumen.downloads.add([itemId]), film.id);
    await expect
      .poll(async () => (await entryFor(page, film.id))?.downloadedBytes ?? 0, { timeout: 30_000 })
      .toBeGreaterThan(size * 0.06);
    const paused = await entryFor(page, film.id);
    await page.evaluate((id) => window.lumen.downloads.pause(id), paused?.id ?? "");
    await expect.poll(async () => (await entryFor(page, film.id))?.status).toBe("paused");
    const heldBefore = (await entryFor(page, film.id))?.downloadedBytes ?? 0;
    expect(heldBefore).toBeLessThan(size * 0.15);
    const fetchedBefore = network.ranges.length;
    network.allow(Number.POSITIVE_INFINITY);

    // Playback reads what is held, then waits on the network where the download stopped.
    await playFromDownloads(page, "Film");
    const boundary = (heldBefore / size) * 30;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds ?? 0,
        {
          timeout: 45_000,
        },
      )
      .toBeGreaterThan(boundary + 2);
    // Bytes fetched for playback are kept: the paused download still grows.
    expect((await entryFor(page, film.id))?.downloadedBytes ?? 0).toBeGreaterThan(heldBefore);
    expect(network.ranges.slice(fetchedBefore).some((start) => start > 0)).toBe(true);
    const playing = await page.evaluate(() => window.lumen.player.state());
    expect(playing?.downloadedRanges?.length ?? 0).toBeGreaterThan(0);
    expect(playing?.paused).toBe(false);

    // A seek far into what is missing plays from there.
    await page.evaluate(
      (sessionId) => window.lumen.player.seek(sessionId, 24),
      playing?.sessionId ?? "",
    );
    await expect
      .poll(
        async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds ?? 0,
        {
          timeout: 30_000,
        },
      )
      .toBeGreaterThan(25);

    // The player reads ahead to the end, so watching fills the paused download, which completes.
    await expect
      .poll(async () => (await entryFor(page, film.id))?.status, { timeout: 60_000 })
      .toBe("completed");
    await leavePlayer(page);
    const [held] = await heldFiles(profile);
    expect(held?.bytes.equals(await readFile(film.path))).toBe(true);
  } finally {
    await proxy.close();
  }
});

test("the free-space limit pauses downloads but never playback, and cleanup rules remove watched downloads", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const { item } = await movies(server, admin.accessToken, ["Film", "Other"]);
  const film = item("Film");
  const other = item("Other");
  // A 100 MB disk with the 10% limit two segments away.
  await writeFile(diskFile, JSON.stringify({ totalBytes: 100e6, freeBytes: 10e6 + 2.5 * SEGMENT }));
  const { page, profile } = desktop;
  await connectDesktop(page, server);
  await page.evaluate((itemId) => window.lumen.downloads.add([itemId]), film.id);
  await expect
    .poll(async () => await entryFor(page, film.id), { timeout: 30_000 })
    .toMatchObject({ status: "waiting", reason: "Paused: disk almost full" });
  const stalled = (await entryFor(page, film.id))?.downloadedBytes ?? 0;
  expect(stalled).toBeLessThan((await readFile(film.path)).length);

  // Playback carries on past what fits on the disk.
  await playFromDownloads(page, "Film");
  await expect
    .poll(
      async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds ?? 0,
      {
        timeout: 30_000,
      },
    )
    .toBeGreaterThan(8);
  await leavePlayer(page);

  // Lowering the limit in Settings lets the download finish.
  await openSettings(page, "Downloads");
  await expect(page.getByText("10% of 100 MB: downloads pause at 10.0 MB free")).toBeVisible();
  const percent = page.getByRole("spinbutton", { name: "Free space limit percent" });
  await percent.fill("4");
  await percent.press("Enter");
  await expect(percent).toBeFocused();
  expect((await downloads(page)).settings.minimumFreeSpacePercent).toBe(10);
  await percent.fill("5");
  await percent.press("Enter");
  await expect
    .poll(async () => (await entryFor(page, film.id))?.status, { timeout: 60_000 })
    .toBe("completed");
  expect((await downloads(page)).settings.minimumFreeSpacePercent).toBe(5);
  await writeFile(diskFile, JSON.stringify({ totalBytes: 1e12, freeBytes: 5e11 }));

  // Watched downloads go as soon as the rule says, unless the viewer keeps them.
  await page.getByRole("combobox", { name: "Delete watched downloads" }).click();
  await page.getByRole("option", { name: "Right after watching" }).click();
  await page.getByRole("button", { name: "Save download settings" }).click();
  await expect
    .poll(async () => (await downloads(page)).settings.deleteWatchedAfter)
    .toBe("immediately");
  await page.keyboard.press("Escape");
  await page.evaluate((itemId) => window.lumen.downloads.add([itemId]), other.id);
  await expect
    .poll(async () => (await entryFor(page, other.id))?.status, { timeout: 60_000 })
    .toBe("completed");
  const kept = await entryFor(page, other.id);
  await page.evaluate((id) => window.lumen.downloads.keep(id, true), kept?.id ?? "");
  for (const title of ["Film", "Other"]) {
    await playFromDownloads(page, title);
    const state = await page.evaluate(() => window.lumen.player.state());
    await page.evaluate(
      ({ sessionId, position }) => window.lumen.player.seek(sessionId, position),
      { sessionId: state?.sessionId ?? "", position: (state?.durationSeconds ?? 30) - 1 },
    );
    await expect
      .poll(() => page.evaluate(() => window.lumen.player.state()), { timeout: 20_000 })
      .toMatchObject({ ended: true });
    await leavePlayer(page);
  }
  await expect.poll(async () => await entryFor(page, film.id), { timeout: 20_000 }).toBeUndefined();
  expect(await entryFor(page, other.id)).toMatchObject({
    keep: true,
    watchedAtMs: expect.any(Number),
  });
  expect(await heldFiles(profile)).toHaveLength(1);

  // Cleaning up by hand: "Delete watched" leaves what the viewer keeps; "Delete all" does not.
  await go(page, "/downloads");
  await page.getByRole("button", { name: "Clean up" }).click();
  await expect(page.getByRole("menuitem", { name: "Delete watched (0)" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await page.getByRole("menuitem", { name: "Delete all downloads" }).click();
  await expect.poll(async () => (await downloads(page)).entries).toEqual([]);
  expect(await heldFiles(profile)).toEqual([]);
  await expect(page.getByText("Nothing downloaded yet")).toBeVisible();
});

test("the streaming cache keeps nothing by default, keeps recent streams within its size, and clears", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const { item } = await movies(server, admin.accessToken, ["Film"]);
  const film = item("Film");
  const { page, profile } = desktop;
  await connectDesktop(page, server);
  const stream = async () => {
    await page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("link", { name: "movies" })
      .click();
    await page
      .getByRole("button", { name: "Play Film", exact: true })
      .first()
      .click({ force: true });
    await expect
      .poll(
        async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds ?? 0,
        {
          timeout: 30_000,
        },
      )
      // Playing at all means the player has read the head and the index at the tail.
      .toBeGreaterThan(1);
    await leavePlayer(page);
  };
  await stream();
  expect(await heldFiles(profile)).toEqual([]);
  expect((await downloads(page)).usage.cacheBytes).toBe(0);

  await openSettings(page, "Downloads");
  await page.getByRole("combobox", { name: "Streaming cache" }).click();
  await page.getByRole("option", { name: "Low (0.5 GB)" }).click();
  expect((await downloads(page)).settings.streamingCache).toBe("none");
  await page.getByRole("button", { name: "Save download settings" }).click();
  await expect.poll(async () => (await downloads(page)).settings.streamingCache).toBe("low");
  await page.keyboard.press("Escape");
  await stream();
  await expect.poll(async () => (await downloads(page)).usage.cacheBytes).toBeGreaterThan(0);
  // Every chunk kept holds exactly the bytes at its place in the file, head and tail alike.
  const original = await readFile(film.path);
  await expect.poll(async () => (await heldChunks(profile)).length).toBeGreaterThan(0);
  for (const { offset, bytes } of await heldChunks(profile))
    expect(bytes.equals(original.subarray(offset, offset + bytes.length))).toBe(true);
  expect(await entryFor(page, film.id)).toBeUndefined();

  await openSettings(page, "Downloads");
  await page.getByRole("button", { name: /^Clear / }).click();
  await expect.poll(async () => (await downloads(page)).usage.cacheBytes).toBe(0);
  expect(await heldFiles(profile)).toEqual([]);
});

test("a stream whose index is at its end plays from the start instead of jumping to the end", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const library = await server.library(admin.accessToken, "movies", []);
  const path = join(library.path, "Long Film.mp4");
  await makeLargeIndexFilm(path);
  const size = (await readFile(path)).length;
  await server.scan(admin.accessToken, library.id);
  const proxy = await new NetworkProxy(server.origin).start();
  const network = meter(proxy, () => server.origin);
  // A long file is still arriving from its start while the player reads its index at the end.
  const startArriving = (_path: string, transfer: Transfer) =>
    transfer.start === 0 && transfer.written >= 2 * 1024 * 1024;
  // The index arrives a piece at a time: the player has its first part, and has let go of the
  // start, before the rest comes.
  network.block(
    (path, transfer) =>
      startArriving(path, transfer) ||
      (transfer.start > size / 2 && transfer.written >= 300 * 1024),
  );
  const { page } = desktop;
  const timeline = () => page.evaluate(() => window.lumen.player.timeline());
  try {
    await connectDesktop(page, proxy);
    // Streams keep nothing on disk by default; what the player reads is held in memory only.
    expect((await downloads(page)).settings.streamingCache).toBe("none");
    await page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("link", { name: "movies" })
      .click();
    await page
      .getByRole("button", { name: "Play Long Film", exact: true })
      .first()
      .click({ force: true });
    // The player lets go of the start once it is reading the index.
    await expect
      .poll(async () =>
        (await timeline()).some(
          (event) => event.kind === "bridge_transfer" && event.fields.termination === "cancel",
        ),
      )
      .toBe(true);
    network.block(startArriving);
    await expect
      .poll(
        async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds ?? 0,
        { timeout: 30_000 },
      )
      .toBeGreaterThan(3);
    // The player read the index at the end, then came back to the start to play.
    const playing = await page.evaluate(() => window.lumen.player.state());
    expect(playing?.ended).toBe(false);
    expect(playing?.positionSeconds ?? 0).toBeLessThan(60);
    const cutTransfers = (await timeline()).filter(
      (event) =>
        event.kind === "bridge_transfer" && event.fields.termination === "upstream_failure",
    );
    expect(cutTransfers).toEqual([]);
    await leavePlayer(page);
  } finally {
    await proxy.close();
  }
});

test("changed files are replaced, revoked downloads are deleted, and signing out removes everything", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const first = await movies(server, admin.accessToken, ["Film"]);
  const second = await movies(server, admin.accessToken, ["Other"]);
  const film = first.item("Film");
  const other = second.item("Other");
  const viewer = await server.api<{ id: string }>("/users", {
    token: admin.accessToken,
    body: {
      username: "viewer",
      displayName: "Viewer",
      password,
      libraryAccess: { scope: "selected", libraryIds: [first.library.id, second.library.id] },
    },
  });
  const { page, profile } = desktop;
  await connectDesktop(page, server, "viewer");
  await page.evaluate((ids) => window.lumen.downloads.add(ids), [film.id, other.id]);
  for (const itemId of [film.id, other.id])
    await expect
      .poll(async () => (await entryFor(page, itemId))?.status, { timeout: 60_000 })
      .toBe("completed");
  expect(await heldFiles(profile)).toHaveLength(2);

  await rename(second.library.path, `${second.library.path}-offline`);
  await server.scan(admin.accessToken, second.library.id, "full");
  await playFromDownloads(page, "Other");
  await leavePlayer(page);

  // The film is re-encoded on the server and the viewer loses the other library.
  await makeFilm(join(first.library.path, "Replacement.mp4"), 20, 900);
  await rm(film.path);
  execFileSync("cp", [join(first.library.path, "Replacement.mp4"), film.path]);
  await rm(join(first.library.path, "Replacement.mp4"));
  const later = new Date(Date.now() + 120_000);
  await utimes(film.path, later, later);
  await server.scan(admin.accessToken, first.library.id);
  await server.api(`/users/${viewer.id}`, {
    token: admin.accessToken,
    method: "PATCH",
    status: 200,
    body: { libraryAccess: { scope: "selected", libraryIds: [first.library.id] } },
  });
  const connectionId = (await page.evaluate(() => window.lumen.accounts.list())).activeConnectionId;
  await page.evaluate((id) => window.lumen.accounts.activate(id), connectionId ?? "");
  await expect
    .poll(async () => await entryFor(page, other.id), { timeout: 30_000 })
    .toBeUndefined();
  await expect
    .poll(
      async () => {
        const files = await heldFiles(profile);
        return files.length === 1 && files[0]?.bytes.equals(await readFile(film.path));
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  expect(await entryFor(page, film.id)).toMatchObject({ status: "completed" });

  await page.evaluate((id) => window.lumen.accounts.remove(id), connectionId ?? "");
  await expect.poll(async () => (await downloads(page)).entries).toEqual([]);
  expect(await heldFiles(profile)).toEqual([]);
});

test("a show keeps its next unwatched episode downloaded as episodes are watched", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const library = await server.library(admin.accessToken, "shows", [
    "Show/Season 1/Show S01E01.mp4",
    "Show/Season 1/Show S01E02.mp4",
    "Show/Season 1/Show S01E03.mp4",
  ]);
  const items = await server.items(admin.accessToken, library.id);
  const show = items.find((entry) => entry.kind === "show");
  const { page } = desktop;
  await connectDesktop(page, server);
  await page.evaluate(() =>
    window.lumen.downloads.updateSettings({ deleteWatchedAfter: "immediately" }),
  );
  await go(page, `/show/${show?.id}`);
  await page.getByRole("button", { name: "Auto-download", exact: true }).click();
  await page.getByRole("menuitem", { name: "Next episode" }).click();
  await expect(page.getByRole("button", { name: "Auto-download: Next episode" })).toBeVisible();
  const autoEpisodes = async () =>
    (await downloads(page)).entries
      .filter((entry) => entry.autoShowId === show?.id)
      .map((entry) => `${entry.item.title}:${entry.status}`);
  await expect.poll(autoEpisodes, { timeout: 30_000 }).toEqual(["Episode 1:completed"]);

  await playFromDownloads(page, "Episode 1");
  const state = await page.evaluate(() => window.lumen.player.state());
  await page.evaluate(({ sessionId, position }) => window.lumen.player.seek(sessionId, position), {
    sessionId: state?.sessionId ?? "",
    position: (state?.durationSeconds ?? 20) - 0.5,
  });
  // The next episode is fetched once this one is watched, and the watched one goes.
  await expect.poll(autoEpisodes, { timeout: 45_000 }).toEqual(["Episode 2:completed"]);
  await leavePlayer(page);
  await page.evaluate(
    (showId) => window.lumen.downloads.showRule({ id: showId, title: "Show" }, null),
    show?.id ?? "",
  );
  await expect.poll(async () => (await downloads(page)).entries).toEqual([]);
});

test("downloads retry an unreachable server, follow a file that changes mid-download, and give way to what is watched", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const token = admin.accessToken;
  const library = await server.library(token, "movies", []);
  await mkdir(join(library.path, "Film"));
  const filmPath = join(library.path, "Film", "Film.mp4");
  await makeFilm(filmPath, 30, 440);
  await copyFile(
    join(repository, "tests/fixtures/still.png"),
    join(library.path, "Film", "poster.png"),
  );
  for (const [title, tone] of [
    ["Other", 520],
    ["Third", 600],
  ] as const)
    await makeFilm(join(library.path, `${title}.mp4`), 30, tone);
  await server.scan(token, library.id);
  const items = await server.items(token, library.id);
  const id = (title: string) => items.find((item) => item.title === title)?.id ?? "";
  // The file a media request names, to hold back one download while others pass.
  const otherStream = (await server.play(token, id("Other"))).streamUrl;
  const size = (await readFile(filmPath)).length;
  let proxy = await new NetworkProxy(server.origin).start();
  const network = meter(proxy, () => server.origin);
  const { app, page, profile } = desktop;
  try {
    await connectDesktop(page, proxy);
    network.allow(size * 0.3);
    await page.evaluate((itemId) => window.lumen.downloads.add([itemId]), id("Film"));
    await expect
      .poll(async () => (await entryFor(page, id("Film")))?.downloadedBytes ?? 0, {
        timeout: 30_000,
      })
      .toBeGreaterThan(size * 0.15);

    if (process.env.LUMEN_BROWSER_PRODUCT !== "server") {
      // The socket stays open but stops delivering bytes. Resume at the last complete chunk.
      await expect.poll(() => network.ranges.length, { timeout: 30_000 }).toBeGreaterThan(1);
      expect(network.ranges[1]).toBe(Math.floor((size * 0.3) / CHUNK) * CHUNK);
    }

    // The server stops answering: the download waits and retries, even when its timer fires
    // before the wall clock reaches the retry, as Node's timer clock allows.
    const restoreTimers = await earlyTimers(app);
    network.failing = true;
    network.breakAll();
    await expect
      .poll(async () => await entryFor(page, id("Film")), { timeout: 30_000 })
      .toMatchObject({ status: "waiting", reason: "Can’t reach the server. Retrying…" });

    // Meanwhile the file is replaced. The bytes already held belong to the old file and go.
    await makeFilm(join(library.path, "Film", "New.mp4"), 24, 700);
    await rm(filmPath);
    await copyFile(join(library.path, "Film", "New.mp4"), filmPath);
    await rm(join(library.path, "Film", "New.mp4"));
    const later = new Date(Date.now() + 120_000);
    await utimes(filmPath, later, later);
    await server.scan(token, library.id);
    network.failing = false;
    network.allow(Number.POSITIVE_INFINITY);
    await expect
      .poll(async () => (await entryFor(page, id("Film")))?.status, { timeout: 60_000 })
      .toBe("completed");
    await restoreTimers();
    const held = await heldFiles(profile);
    expect(held).toHaveLength(1);
    expect(held[0]?.bytes.equals(await readFile(filmPath))).toBe(true);
    await go(page, "/downloads");
    await expect(page.getByRole("listitem", { name: "Film" }).locator("img")).toHaveAttribute(
      "src",
      /^data:image\/png;base64,/,
    );

    // One download at a time: the other waits its turn until the viewer starts watching it.
    network.block((path) => path.startsWith(otherStream));
    await page.evaluate((ids) => window.lumen.downloads.add(ids), [id("Other"), id("Third")]);
    await expect.poll(async () => (await entryFor(page, id("Other")))?.status).toBe("downloading");
    expect((await entryFor(page, id("Third")))?.status).toBe("queued");
    await page.evaluate((ids) => window.lumen.downloads.add(ids), [id("Third")]);
    expect((await downloads(page)).entries).toHaveLength(3);
    await playFromDownloads(page, "Third");
    await expect
      .poll(async () => (await entryFor(page, id("Third")))?.status, { timeout: 60_000 })
      .toBe("completed");
    await leavePlayer(page);
    // Back to the one that gave way; removing it mid-download stops it and frees its space.
    await expect.poll(async () => (await entryFor(page, id("Other")))?.status).toBe("downloading");
    const other = await entryFor(page, id("Other"));
    await page.evaluate((entryId) => window.lumen.downloads.remove(entryId), other?.id ?? "");
    await expect.poll(async () => await entryFor(page, id("Other"))).toBeUndefined();
    await expect.poll(async () => (await heldFiles(profile)).length).toBe(2);

    // The server vanishes while the app is open: a download still plays.
    await proxy.close();
    await playFromDownloads(page, "Film");
    await expect
      .poll(
        async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds ?? 0,
        { timeout: 30_000 },
      )
      .toBeGreaterThan(2);
    await leavePlayer(page);
    proxy = await new NetworkProxy(server.origin).start();
  } finally {
    await proxy.close();
  }
});

test("withdrawing download permission mid-download fails it with the server's reason, and removing a playing download keeps it playing", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const { item } = await movies(server, admin.accessToken, ["Film", "Other"]);
  const film = item("Film");
  const other = item("Other");
  const size = (await readFile(film.path)).length;
  const viewer = await server.api<{ id: string }>("/users", {
    token: admin.accessToken,
    body: { username: "viewer", displayName: "Viewer", password, libraryAccess: { scope: "all" } },
  });
  const proxy = await new NetworkProxy(server.origin).start();
  const network = meter(proxy, () => server.origin);
  const { page, profile } = desktop;
  try {
    await connectDesktop(page, proxy, "viewer");
    network.allow(size * 0.3);
    await page.evaluate((itemId) => window.lumen.downloads.add([itemId]), film.id);
    await expect
      .poll(async () => (await entryFor(page, film.id))?.downloadedBytes ?? 0, {
        timeout: 30_000,
      })
      .toBeGreaterThan(size * 0.15);
    await server.api(`/users/${viewer.id}`, {
      token: admin.accessToken,
      method: "PATCH",
      status: 200,
      body: { canDownload: false },
    });
    network.allow(Number.POSITIVE_INFINITY);
    network.breakAll();
    await expect
      .poll(async () => await entryFor(page, film.id), { timeout: 30_000 })
      .toMatchObject({ status: "failed", reason: "Downloads are turned off for you" });
    await go(page, `/item/${other.id}`);
    await page.getByRole("button", { name: "Download", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Downloads are turned off for you");

    // Allowed again, the download resumes from where it stopped.
    await server.api(`/users/${viewer.id}`, {
      token: admin.accessToken,
      method: "PATCH",
      status: 200,
      body: { canDownload: true },
    });
    const failed = await entryFor(page, film.id);
    await page.evaluate((id) => window.lumen.downloads.resume(id), failed?.id ?? "");
    await expect
      .poll(async () => (await entryFor(page, film.id))?.status, { timeout: 60_000 })
      .toBe("completed");

    // Removing it while it plays frees its space; playback streams on.
    await playFromDownloads(page, "Film");
    await page.evaluate((id) => window.lumen.downloads.remove(id), failed?.id ?? "");
    await expect.poll(async () => await entryFor(page, film.id)).toBeUndefined();
    const position = (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds ?? 0;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds ?? 0,
        {
          timeout: 20_000,
        },
      )
      .toBeGreaterThan(position + 2);
    expect((await page.evaluate(() => window.lumen.player.state()))?.paused).toBe(false);
    await leavePlayer(page);
    await expect.poll(async () => (await heldFiles(profile)).length).toBe(0);
  } finally {
    await proxy.close();
  }
});

test("a server without downloads offers none, and its streams play as before", async ({
  server,
  admin,
  desktop,
}) => {
  const { item } = await movies(server, admin.accessToken, ["Film"]);
  const film = item("Film");
  // An older server: no downloads capability, and no file revision to keep bytes under.
  const proxy = await new NetworkProxy(server.origin).start();
  proxy.intercept = async (request, response) => {
    const older =
      (request.method === "GET" && request.url === "/api/v1/server") ||
      (request.method === "POST" && request.url === "/api/v1/playback/sessions");
    if (!older) return false;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const upstream = await fetch(new URL(request.url ?? "/", server.origin), {
      method: request.method ?? "GET",
      headers: {
        authorization: request.headers.authorization ?? "",
        "content-type": request.headers["content-type"] ?? "application/json",
      },
      ...(request.method === "POST" ? { body: Buffer.concat(chunks).toString("utf8") } : {}),
    });
    const body = (await upstream.json()) as {
      capabilities?: Record<string, boolean>;
      media?: { revision?: string };
    };
    delete body.capabilities?.downloads;
    delete body.media?.revision;
    response.writeHead(upstream.status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
    return true;
  };
  const { page, profile } = desktop;
  try {
    await connectDesktop(page, proxy);
    await page.evaluate(() => window.lumen.downloads.updateSettings({ streamingCache: "low" }));
    await go(page, `/item/${film.id}`);
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Download", exact: true })).toHaveCount(0);
    expect((await downloads(page)).available).toBe(false);
    await expect(
      page.evaluate((itemId) => window.lumen.downloads.add([itemId]), film.id),
    ).rejects.toThrow("This server does not support downloads");
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect
      .poll(
        async () => (await page.evaluate(() => window.lumen.player.state()))?.positionSeconds ?? 0,
        { timeout: 30_000 },
      )
      .toBeGreaterThan(2);
    await leavePlayer(page);
    // Without a revision nothing is kept, even with the cache on.
    expect(await heldFiles(profile)).toEqual([]);
  } finally {
    await proxy.close();
  }
});

test("an interrupted download resumes after a crash, refetching what was half-written and renewing a lapsed grant", async ({
  server,
  admin,
  desktop,
}) => {
  await requireDownloads(server);
  const { item } = await movies(server, admin.accessToken, ["Film"]);
  const film = item("Film");
  const size = (await readFile(film.path)).length;
  const proxy = await new NetworkProxy(server.origin).start();
  const network = meter(proxy, () => server.origin);
  network.allow(size * 0.6);
  const { page, profile } = desktop;
  const environment = {
    LUMEN_E2E_MEDIA_CHUNK_BYTES: String(CHUNK),
    LUMEN_E2E_MEDIA_SEGMENT_BYTES: String(SEGMENT),
    LUMEN_E2E_DISK_FILE: diskFile,
  };
  let reopened: Awaited<ReturnType<typeof launchDesktop>> | null = null;
  try {
    await connectDesktop(page, proxy);
    await page.evaluate((itemId) => window.lumen.downloads.add([itemId]), film.id);
    await expect
      .poll(async () => (await entryFor(page, film.id))?.downloadedBytes ?? 0, {
        timeout: 30_000,
      })
      .toBeGreaterThan(size * 0.4);
    // Five weeks pass with the app in use: the download's grant lapses, the sign-in does not.
    for (let days = 0; days < 35; days += 5) {
      await server.advanceTime(5 * 24 * 3_600_000);
      await page.evaluate(() => window.lumen.library.list());
    }
    await closeDesktop(desktop.app);

    // The crash: a segment shorter than its index records, and a folder no index describes.
    const [held] = await heldFiles(profile);
    const segments = (await readdir(held?.directory ?? ""))
      .filter((name) => name.startsWith("seg-"))
      .sort();
    const last = join(held?.directory ?? "", segments.at(-1) ?? "");
    await writeFile(last, (await readFile(last)).subarray(0, CHUNK / 2));
    const stray = join(profile, "media", "server", "source", "revision");
    await mkdir(stray, { recursive: true });
    await writeFile(join(stray, "seg-000000.bin"), "left behind");

    network.allow(Number.POSITIVE_INFINITY);
    reopened = await launchDesktop(profile, false, environment);
    const restarted = await mainDesktopPage(reopened);
    await expect
      .poll(async () => (await entryFor(restarted, film.id))?.status, { timeout: 60_000 })
      .toBe("completed");
    const files = await heldFiles(profile);
    expect(files).toHaveLength(1);
    expect(files[0]?.bytes.equals(await readFile(film.path))).toBe(true);
    expect(await readdir(join(profile, "media", "server")).catch(() => [])).toEqual([]);

    if (process.env.LUMEN_BROWSER_PRODUCT !== "server") {
      // A completed download also needs repair if part of its file was lost while closed.
      await closeDesktop(reopened);
      reopened = null;
      // Settings written before aggressive downloads were introduced still open.
      const path = join(profile, "downloads", "downloads.json");
      const saved = JSON.parse(await readFile(path, "utf8")) as {
        settings: { aggressiveDownloads?: boolean };
      };
      delete saved.settings.aggressiveDownloads;
      await writeFile(path, JSON.stringify(saved));
      await rm(join(held?.directory ?? "", "seg-000000.bin"));
      network.ranges.length = 0;
      network.sent = 0;
      reopened = await launchDesktop(profile, false, environment);
      const repaired = await mainDesktopPage(reopened);
      await expect.poll(async () => (await entryFor(repaired, film.id))?.status).toBe("completed");
      expect((await downloads(repaired)).settings.aggressiveDownloads).toBe(false);
      expect(network.ranges).toEqual([0]);
      expect(network.sent).toBe(SEGMENT);
      expect((await heldFiles(profile))[0]?.bytes.equals(await readFile(film.path))).toBe(true);
    }
  } finally {
    if (reopened) await closeDesktop(reopened);
    await proxy.close();
  }
});
