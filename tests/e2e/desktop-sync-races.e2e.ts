import { watchPosition } from "@lumen/contracts";
import type { ElectronApplication } from "@playwright/test";
import { type PlaybackDiagnosticEvent, WatchGroupClient } from "../../packages/client/src/index";
import { connectDesktop, expect, test } from "./support/desktop";
import { mediaWire, type WireEntry } from "./support/media-wire";
import { latch, NetworkProxy } from "./support/proxy";

const isSpeed = (entry: WireEntry) => entry.command === "speed";

type Timeline = () => Promise<ReadonlyArray<PlaybackDiagnosticEvent>>;

// The watch controller's recovery backoff after each consecutive failure: 1 s, 2 s, then 4 s.
const backoffMs = (failure: number) => 1000 * 2 ** (failure - 1);

/**
 * Moves the main process's clock forward as if time had passed, so a backoff deadline is reached
 * without waiting it out. The controller still decides when that deadline is.
 */
const mainClock = async (app: ElectronApplication) => {
  const original = await app.evaluateHandle(() => Date.now);
  return {
    advance: (ms: number) =>
      app.evaluate((_electron, ms) => {
        const now = Date.now;
        Date.now = () => now() + ms;
      }, ms),
    restore: async () => {
      await app.evaluate((_electron, now) => {
        Date.now = now;
      }, original);
      await original.dispose();
    },
  };
};

/** Moves player off the group clock until the controller sends the speed correction `reached` finds. */
const provoke = async (
  wire: ReturnType<typeof mediaWire>,
  owner: WatchGroupClient,
  timeline: Timeline,
  mode: "hold-speed" | "fail-speed",
  reached: (afterId: number) => Promise<WireEntry | null | undefined>,
) => {
  // Later disturbances keep the first one's direction, which a scenario may depend on.
  let speed: number | undefined;
  for (let disturbance = 1; ; disturbance += 1) {
    const playback = owner.status.group?.playback;
    expect(playback?.paused).toBe(false);
    if (!playback) throw new Error("Group playback is missing");
    const startedAtMs = Date.now();
    const attempt = await wire.disturb(mode, watchPosition(playback, owner.serverNow), speed);
    speed = attempt.expectedSpeed;
    const settledAtMs = Date.now();
    const direction = Math.sign(attempt.expectedSpeed - 1);
    let correction: WireEntry | null | undefined;
    await expect
      .poll(
        async () => {
          correction = await reached(attempt.afterId);
          if (correction) return true;
          // A loaded runner can play slowly after the seek and absorb the drift before the
          // controller has sustained it long enough to correct. Disturb again only when the
          // controller itself measured the drift gone, or corrected less than expected.
          const passed = (await wire.snapshot()).commands.some(
            (entry) =>
              entry.id > attempt.afterId &&
              isSpeed(entry) &&
              entry.outcome === "sent" &&
              entry.speed !== 1,
          );
          const absorbed = (await timeline()).some(
            ({ atMs, kind, fields }) =>
              atMs >= settledAtMs &&
              kind === "watch_synchronization" &&
              fields.event === "drift_sample" &&
              fields.advancing === true &&
              (Math.sign(Number(fields.driftSeconds)) !== direction ||
                Math.abs(Number(fields.driftSeconds)) < 0.15),
          );
          return passed || absorbed;
        },
        { timeout: 8000, intervals: [25, 50, 100] },
      )
      .toBe(true);
    if (correction) {
      expect(correction).toMatchObject({ command: "speed", speed: attempt.expectedSpeed });
      return { ...attempt, correction, startedAtMs };
    }
    expect(disturbance, "Playback absorbed every disturbance before a correction").toBeLessThan(3);
    await wire.release();
  }
};

const captureSpeed = async (
  wire: ReturnType<typeof mediaWire>,
  owner: WatchGroupClient,
  timeline: Timeline,
  mode: "hold-speed" | "fail-speed",
) => {
  if (mode === "fail-speed") {
    const rejection = await provoke(wire, owner, timeline, mode, async (afterId) =>
      (await wire.snapshot()).commands.find(
        (entry) => entry.id > afterId && entry.outcome === "rejected",
      ),
    );
    await expect
      .poll(async () =>
        (await wire.snapshot()).commands.find(
          (entry) =>
            entry.id > rejection.correction.id && isSpeed(entry) && entry.error === "success",
        ),
      )
      .toMatchObject({ command: "speed", speed: 1 });
    await wire.release();
  }
  const { correction: captured, ...attempt } = await provoke(
    wire,
    owner,
    timeline,
    "hold-speed",
    async () => (await wire.snapshot()).captured,
  );
  expect(captured.outcome).toBe("held");
  return { ...attempt, captured };
};

test.use({ mediaFaults: true });
for (const scenario of ["hold-speed", "fail-speed", "hold-sample", "disconnect"] as const)
  test(
    scenario === "hold-sample"
      ? "a late player sample reply after media replacement leaves the new session intact"
      : `real player synchronization survives ${scenario} during ${scenario === "disconnect" ? "network disconnection" : "group departure"}`,
    async ({ server, admin, desktop }, testInfo) => {
      const library = await server.library(admin.accessToken, "movies", [], {
        "Film.mp4": "playback-sync.mp4",
        "Other.mp4": "playback-sync.mp4",
      });
      const items = await server.items(admin.accessToken, library.id);
      const film = items.find((item) => item.title === "Film")?.id ?? "";
      const other = items.find((item) => item.title === "Other")?.id ?? "";
      const owner = new WatchGroupClient(
        { serverOrigin: server.origin, watchAuthentication: () => ({ token: admin.accessToken }) },
        () => {},
        false,
      );
      const { page, app } = desktop;
      const wire = mediaWire(app, page);
      const proxy = await new NetworkProxy(server.origin).start();
      const timeline = () =>
        page.evaluate(() =>
          // Server compatibility also exercises an older released desktop without this export.
          typeof window.lumen.player.timeline === "function" ? window.lumen.player.timeline() : [],
        );
      owner.connect();
      try {
        await expect.poll(() => owner.status.connection).toBe("connected");
        await owner.action({ type: "create", name: "Races", password: "" });
        await connectDesktop(page, proxy);
        await expect
          .poll(() => page.evaluate(async () => (await window.lumen.watch.state()).connection))
          .toBe("connected");
        const groupId = owner.status.group?.id ?? "";
        await page.evaluate(
          (groupId) => window.lumen.watch.action({ type: "join", groupId, password: "" }),
          groupId,
        );
        await owner.action({ type: "play", itemId: film, positionSeconds: 1 });
        await expect
          .poll(() => page.evaluate(() => window.lumen.player.state()))
          .toMatchObject({ itemId: film, paused: false });
        await expect.poll(() => wire.position()).toBeGreaterThan(1.2);
        if (scenario !== "hold-sample" && (await timeline()).length > 0) {
          // Wait for the controller to observe advancing playback after startup seeking.
          // A real clock may retain soft drift, which does not need to reach zero first.
          await expect
            .poll(async () => {
              const sample = (await timeline()).findLast(
                (event) =>
                  event.kind === "watch_synchronization" && event.fields.event === "drift_sample",
              );
              return sample?.fields.advancing === true && sample.fields.seek === false;
            })
            .toBe(true);
        }
        if (scenario === "hold-sample") {
          await wire.arm("hold-sample");
          await expect
            .poll(async () => (await wire.snapshot()).captured?.outcome, {
              timeout: 8000,
              intervals: [25, 50, 100],
            })
            .toBe("held");
          const captured = (await wire.snapshot()).captured;
          expect(captured?.command).toBe("sample");
          await owner.action({ type: "play", itemId: other, positionSeconds: 0, replaces: film });
          await expect
            .poll(() => page.evaluate(() => window.lumen.player.state()), {
              timeout: 3000,
              intervals: [25, 50, 100],
            })
            .toMatchObject({ itemId: other });
          const replacement = await page.evaluate(() => window.lumen.player.state());
          const beforeRelease = (await wire.snapshot()).commands.at(-1)?.id ?? 0;
          await wire.release();
          // The replacement plays in the same player, so the late reply arrives where it now plays.
          await expect
            .poll(async () =>
              (await wire.snapshot()).commands.some(
                (entry) =>
                  entry.id > beforeRelease &&
                  entry.command === "sample" &&
                  entry.error === "success",
              ),
            )
            .toBe(true);
          // The group can still be waiting for the replacement to buffer when the old reply arrives.
          await expect
            .poll(() => page.evaluate(() => window.lumen.player.state()))
            .toMatchObject({ itemId: other, sessionId: replacement?.sessionId, paused: false });
          expect(await wire.speed()).toBe(1);
          const commands = (await wire.snapshot()).commands;
          expect(commands.find((entry) => entry.id === captured?.id)?.outcome).toBe("released");
          expect(commands.findLast((entry) => entry.command === "load")?.generation).not.toBe(
            captured?.generation,
          );
          // A delayed stop must never stop the replacement.
          await wire.arm("hold-stop");
          await owner.action({ type: "play", itemId: film, positionSeconds: 0, replaces: other });
          await expect
            .poll(
              async () => {
                const { captured, commands } = await wire.snapshot();
                return (
                  captured !== null &&
                  commands.some(
                    (entry) => entry.command === "load" && entry.generation > captured.generation,
                  )
                );
              },
              { timeout: 3000, intervals: [25, 50, 100] },
            )
            .toBe(true);
          const stuck = (await wire.snapshot()).captured;
          expect(stuck?.command).toBe("stop");
          expect(stuck?.outcome).toBe("held");
          await wire.release();
          await expect
            .poll(() => page.evaluate(() => window.lumen.player.state()))
            .toMatchObject({ itemId: film, paused: false });
          expect(
            (await wire.snapshot()).commands.findLast((entry) => entry.command === "load")
              ?.generation,
          ).not.toBe(stuck?.generation);
        } else {
          let initialCorrection: number | undefined;
          if (scenario === "disconnect") {
            // Exercise the previously missed case within an existing scenario, without another test.
            initialCorrection = (await captureSpeed(wire, owner, timeline, "hold-speed"))
              .expectedSpeed;
            await wire.release();
            await expect.poll(() => wire.speed()).toBe(initialCorrection);
          }
          const { expectedSpeed, captured, startedAtMs } = await captureSpeed(
            wire,
            owner,
            timeline,
            scenario === "fail-speed" ? "fail-speed" : "hold-speed",
          );
          if (initialCorrection !== undefined) expect(expectedSpeed).not.toBe(initialCorrection);
          const diagnostics = await timeline();
          if (diagnostics.length) {
            const correction = diagnostics.findLast(
              (event) =>
                event.atMs >= startedAtMs &&
                event.kind === "watch_synchronization" &&
                event.fields.event === "drift_sample" &&
                event.fields.chosenSpeed === expectedSpeed,
            );
            expect(correction?.fields).toMatchObject({ advancing: true, seek: false });
            const drift = Number(correction?.fields.driftSeconds);
            expect(Math.abs(drift)).toBeGreaterThanOrEqual(0.15);
            expect(Math.abs(drift)).toBeLessThan(1);
            expect(Math.sign(drift)).toBe(Math.sign(expectedSpeed - 1));
          }
          const leaving =
            scenario === "disconnect"
              ? Promise.resolve()
              : page.evaluate(() => window.lumen.watch.action({ type: "leave" }));
          // Observe the transition while the write is held, before awaiting its queued reset.
          try {
            if (scenario === "disconnect") {
              proxy.disconnectWatch();
              await expect
                .poll(
                  () => page.evaluate(async () => (await window.lumen.watch.state()).connection),
                  { timeout: 2000, intervals: [25, 50, 100] },
                )
                .not.toBe("connected");
            } else
              await expect
                .poll(() => owner.status.group?.members.length, {
                  timeout: 2000,
                  intervals: [25, 50, 100],
                })
                .toBe(1);
          } finally {
            await wire.release();
            await leaving;
          }
          await expect.poll(() => wire.speed()).toBe(1);
          const commands = (await wire.snapshot()).commands;
          expect(commands.find((entry) => entry.id === captured.id)).toMatchObject({
            outcome: "released",
            error: "success",
          });
          expect(commands.find((entry) => entry.id > captured.id && isSpeed(entry))).toMatchObject({
            command: "speed",
            speed: 1,
            error: "success",
          });
        }
        expect(
          (await wire.snapshot()).expired,
          "No fault may outlive its four-second hold budget",
        ).toEqual([]);
      } finally {
        try {
          const evidence = await Promise.allSettled([
            wire.snapshot(),
            timeline(),
            page.evaluate(() => window.lumen.player.state()),
          ]);
          await testInfo.attach("sync race timeline", {
            body: JSON.stringify(
              { group: owner.status.group, serverNow: owner.serverNow, evidence },
              null,
              2,
            ),
            contentType: "application/json",
          });
        } finally {
          await wire.release();
          owner.close();
          await page.evaluate(() => window.lumen.player.stop());
          await proxy.close();
        }
      }
    },
  );

for (const recovery of ["resume", "exhaustion", "leave", "replace", "end", "runtime"] as const)
  test(`watch playback reloads unloaded media: ${recovery}`, async ({
    server,
    admin,
    desktop,
  }, testInfo) => {
    const library = await server.library(admin.accessToken, "movies", [], {
      "Film.mp4": "playback-sync.mp4",
      "Other.mp4": "playback-sync.mp4",
    });
    const items = await server.items(admin.accessToken, library.id);
    const itemId = items.find((item) => item.title === "Film")?.id ?? "";
    const other = items.find((item) => item.title === "Other")?.id ?? "";
    const owner = new WatchGroupClient(
      { serverOrigin: server.origin, watchAuthentication: () => ({ token: admin.accessToken }) },
      () => {},
      false,
    );
    const proxy = await new NetworkProxy(server.origin).start();
    const { page, app } = desktop;
    const wire = mediaWire(app, page);
    owner.connect();
    try {
      await expect.poll(() => owner.status.connection).toBe("connected");
      await owner.action({ type: "create", name: "Recovery", password: "" });
      await connectDesktop(page, proxy);
      await expect
        .poll(() => page.evaluate(async () => (await window.lumen.watch.state()).connection))
        .toBe("connected");
      await page.evaluate(
        (groupId) => window.lumen.watch.action({ type: "join", groupId, password: "" }),
        owner.status.group?.id ?? "",
      );
      await owner.action({ type: "play", itemId, positionSeconds: recovery === "end" ? 58 : 2 });
      await expect
        .poll(() => page.evaluate(() => window.lumen.player.state()))
        .toMatchObject({ itemId, paused: false });
      const original = await page.evaluate(() => window.lumen.player.state());
      const group = owner.status.group;
      const member = (await page.evaluate(() => window.lumen.watch.state())).memberId;
      if (recovery === "end") {
        await expect
          .poll(() => page.evaluate(() => window.lumen.player.state()))
          .toMatchObject({ ended: true });
        // A status refresh must not treat normal completion as a broken player.
        const lastCommand = (await wire.snapshot()).commands.at(-1)?.id ?? 0;
        await page.evaluate(() => window.lumen.watch.action({ type: "list" }));
        await expect
          .poll(
            async () =>
              (await wire.snapshot()).commands.filter(
                (entry) => entry.command === "sample" && entry.id > lastCommand,
              ).length,
          )
          .toBeGreaterThan(5);
        expect((await page.evaluate(() => window.lumen.watch.state())).error).toBeNull();
        expect(await page.locator("video").evaluate((video: HTMLVideoElement) => video.ended)).toBe(
          true,
        );
        expect((await page.evaluate(() => window.lumen.player.state()))?.sessionId).toBe(
          original?.sessionId,
        );
        await owner.action({ type: "seek", itemId, positionSeconds: 3 });
        await expect.poll(() => wire.position().catch(() => Infinity)).toBeLessThan(10);
        return;
      }
      const watchError = async () => (await page.evaluate(() => window.lumen.watch.state())).error;
      if (recovery === "runtime") {
        let sessionId = original?.sessionId;
        const clock = await mainClock(app);
        try {
          for (let failure = 0; failure < 4; failure++) {
            await wire.crash();
            if (failure < 3) {
              // The controller records the failure in the same turn as this diagnostic.
              await expect
                .poll(async () =>
                  (await page.evaluate(() => window.lumen.player.timeline())).some(
                    (event) =>
                      event.kind === "playback_failure" && event.fields.sessionId === sessionId,
                  ),
                )
                .toBe(true);
              await clock.advance(backoffMs(failure + 1));
              await expect
                .poll(
                  async () => {
                    const state = await page.evaluate(() => window.lumen.player.state());
                    return state !== null && state.sessionId !== sessionId && !state.paused;
                  },
                  { timeout: 15000 },
                )
                .toBe(true);
              sessionId = (await page.evaluate(() => window.lumen.player.state()))?.sessionId;
            }
          }
          await expect.poll(watchError).toContain("Retry playback");
        } finally {
          await clock.restore();
        }
        await page.evaluate(() => window.lumen.watch.retry());
        await expect
          .poll(() => page.evaluate(() => window.lumen.player.state()))
          .toMatchObject({ itemId, paused: false });
        expect(
          (await page.evaluate(() => window.lumen.player.timeline())).some(
            (event) => event.kind === "playback_failure",
          ),
        ).toBe(true);
        expect((await page.evaluate(() => window.lumen.watch.state())).memberId).toBe(member);
        return;
      }
      let attempts = 0;
      const held = latch();
      const release = latch();
      proxy.intercept = async (request, response) => {
        if (request.method !== "POST" || request.url !== "/api/v1/playback/sessions") return false;
        attempts++;
        if (recovery === "exhaustion") {
          response.writeHead(503, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ message: `Injected media outage ${attempts}` }));
          return true;
        }
        if (recovery === "leave" || recovery === "replace") {
          if (attempts === 1) {
            held.release();
            await release.promise;
          }
        }
        return false;
      };
      await wire.unload();
      if (recovery === "exhaustion") {
        const clock = await mainClock(app);
        try {
          // Unloaded media is the first failure; each refused attempt to reload it is the next.
          await expect.poll(watchError, { intervals: [25, 50, 100] }).toContain("Reloading media");
          await clock.advance(backoffMs(1));
          for (const attempt of [1, 2]) {
            await expect.poll(watchError).toContain(`Injected media outage ${attempt}`);
            await clock.advance(backoffMs(attempt + 1));
          }
          await expect.poll(watchError, { timeout: 15000 }).toContain("Retry playback");
          expect(attempts).toBe(3);
          // Move past every backoff deadline, then deliver another group status.
          await clock.advance(60_000);
          await page.evaluate(() => window.lumen.watch.action({ type: "list" }));
        } finally {
          await clock.restore();
        }
        expect(attempts).toBe(3);
        proxy.intercept = async () => false;
        await page.evaluate(() => window.lumen.watch.retry());
      }
      if (recovery === "leave" || recovery === "replace") {
        try {
          await held.promise;
          if (recovery === "leave")
            await page.evaluate(() => window.lumen.watch.action({ type: "leave" }));
          else await owner.action({ type: "play", itemId: other, positionSeconds: 4 });
          if (recovery === "leave") {
            await expect.poll(() => page.evaluate(() => window.lumen.player.state())).toBeNull();
            await expect
              .poll(async () => (await page.evaluate(() => window.lumen.watch.state())).group)
              .toBeNull();
          } else {
            await expect
              .poll(() => page.evaluate(() => window.lumen.player.state()))
              .toMatchObject({ itemId: other, paused: false });
            await expect.poll(() => wire.position()).toBeGreaterThan(4);
          }
        } finally {
          proxy.intercept = async () => false;
          release.release();
        }
        return;
      }
      await expect
        .poll(
          async () => {
            const state = await page.evaluate(() => window.lumen.player.state());
            return (
              state !== null &&
              state.sessionId !== original?.sessionId &&
              state.itemId === itemId &&
              !state.paused
            );
          },
          { timeout: 15000 },
        )
        .toBe(true);
      await expect.poll(() => wire.position()).toBeGreaterThan(2);
      expect(owner.status.group?.revision).toBe(group?.revision);
      expect((await page.evaluate(() => window.lumen.watch.state())).memberId).toBe(member);
      await testInfo.attach("recovery-proof", {
        body: JSON.stringify(
          {
            before: original,
            after: await page.evaluate(() => window.lumen.player.state()),
            watch: await page.evaluate(() => window.lumen.watch.state()),
          },
          null,
          2,
        ),
        contentType: "application/json",
      });
    } finally {
      try {
        await testInfo.attach("recovery-state", {
          body: JSON.stringify(
            await page.evaluate(async () => ({
              player: await window.lumen.player.state(),
              watch: await window.lumen.watch.state(),
              timeline: await window.lumen.player.timeline(),
            })),
            null,
            2,
          ),
          contentType: "application/json",
        });
      } finally {
        owner.close();
        await proxy.close();
      }
    }
  });

test("watch groups keep the local FFmpeg buffer from startup through pause and resume", async ({
  server,
  admin,
  desktop,
}) => {
  const library = await server.library(admin.accessToken, "movies", [], {
    "Film.mkv": "playback-ac3.mkv",
  });
  const itemId = (await server.items(admin.accessToken, library.id))[0]?.id ?? "";
  const { page, app } = desktop;
  const wire = mediaWire(app, page);
  await connectDesktop(page, server);
  await expect
    .poll(() => page.evaluate(async () => (await window.lumen.watch.state()).connection))
    .toBe("connected");
  await page.evaluate(async (itemId) => {
    await window.lumen.watch.action({ type: "create", name: "Stream", password: "" });
    await window.lumen.watch.action({ type: "play", itemId, positionSeconds: 2 });
  }, itemId);
  const state = () => page.evaluate(() => window.lumen.player.state());
  await expect.poll(state).toMatchObject({ paused: false, itemId });
  const loads = async () =>
    (await wire.snapshot()).commands.filter((entry) => entry.command === "load").length;
  expect(await loads()).toBe(1);
  await expect
    .poll(async () => (await state())?.bufferedRanges[0]?.endSeconds ?? 0)
    .toBeGreaterThan(11);
  const win = await app.browserWindow(page);
  for (const target of [5, 10, 3, 1]) {
    const original = await page.locator("video").elementHandle();
    const before = await loads();
    const cursor = (await wire.snapshot()).commands.at(-1)?.id ?? 0;
    await page.evaluate(
      ({ itemId, target }) =>
        window.lumen.watch.action({ type: "pause", paused: true, itemId, positionSeconds: target }),
      { itemId, target },
    );
    await expect.poll(state).toMatchObject({ paused: true, positionSeconds: target });
    const reload = target === 1; // The initial stream starts at two seconds.
    const expected = reload ? before + 1 : before;
    await expect
      .poll(async () => {
        const { commands } = await wire.snapshot();
        return commands.findLast(
          (entry) => entry.id > cursor && entry.command === (reload ? "load" : "seek"),
        )?.error;
      })
      .toBe("success");
    // The fixture is solid red. A paused decoder with no displayed frame would be black.
    await expect
      .poll(() =>
        win.evaluate(async (window) => {
          const { width, height } = window.getContentBounds();
          const pixel = await window.webContents.capturePage({
            x: Math.floor(width / 2),
            y: Math.floor(height / 2),
            width: 1,
            height: 1,
          });
          return pixel.toBitmap()[2] ?? 0;
        }),
      )
      .toBeGreaterThan(200);
    if (!reload) expect(await original.evaluate((v) => v.isConnected)).toBe(true);
    expect(await loads()).toBe(expected);
    // The replacement must start paused. Even a brief play advances the decoder past the hold.
    if (reload)
      await expect
        .poll(async () => {
          const { commands } = await wire.snapshot();
          const load = commands.findLastIndex((entry) => entry.command === "load");
          return commands.slice(load).find((entry) => entry.command === "pause");
        })
        .toMatchObject({ paused: true, error: "success" });
    await page.evaluate(
      ({ itemId, target }) =>
        window.lumen.watch.action({
          type: "pause",
          paused: false,
          itemId,
          positionSeconds: target,
        }),
      { itemId, target },
    );
    await expect.poll(state).toMatchObject({ paused: false });
    await expect.poll(async () => (await state())?.positionSeconds).toBeGreaterThan(target);
    expect(await loads()).toBe(expected);
  }
  await expect.poll(async () => (await state())?.positionSeconds).toBeGreaterThan(6);
  await page.evaluate(() => window.lumen.player.stop());
});
