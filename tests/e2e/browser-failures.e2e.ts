import type { Route } from "@playwright/test";
import { often, openMovie, pause, playing, signIn } from "./support/browser";
import { collectBrowserErrors } from "./support/browser-errors";
import { openDatabase } from "./support/database";
import { expect, test } from "./support/server";

test("Home keeps cached shelves usable through a failed refresh and reconciles on retry", async ({
  server,
  admin,
  page,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", ["Film.mp4", "Other.mp4"]);
  const film = (await server.items(token, library.id)).find((item) => item.title === "Film");
  await server.api(`/items/${film?.id}/watch-state`, {
    token,
    method: "PUT",
    body: { positionSeconds: 5, completed: false },
  });
  const home = "**/api/v1/home";
  const retry = page.getByRole("button", { name: "Try again" });
  const notice = page.getByRole("status").filter({ hasText: "refresh Home" });
  const watching = page.getByRole("heading", { name: "Continue watching" });
  const other = page.getByRole("button", { name: "Play Other" });
  await page.clock.install();
  await page.route(home, (route) => route.abort("connectionreset"));
  await signIn(page, server);
  await expect(page.getByText("Couldn’t load Home")).toBeVisible();
  await page.unroute(home);
  await retry.click();
  await expect(watching).toBeVisible();

  await page.getByRole("link", { name: /^Search/ }).click();
  await page.route(home, (route) => route.abort("connectionreset"));
  await page.getByRole("link", { name: "Home" }).click();
  await expect(retry).toBeVisible();
  await expect(watching).toBeVisible();
  const card = page.getByRole("article").filter({ hasText: "Film" }).first();
  await card.hover();
  const refresh = Promise.withResolvers<Route>();
  await page.route(home, refresh.resolve, { times: 1 });
  await card.getByRole("button", { name: "Mark Film as watched" }).click();
  const held = await refresh.promise;
  await expect(notice.getByRole("button")).toBeDisabled();
  await held.abort("connectionreset");
  await expect(retry).toBeEnabled();
  await page.unroute(home);
  await retry.click();
  await expect(watching).toBeHidden();
  await expect(other).toBeVisible();
  await expect(notice).toBeHidden();

  await page.route(home, (route) => route.fulfill({ status: 503 }));
  await page.clock.fastForward(30_001);
  await expect(notice).toBeVisible();
  await expect(other).toBeVisible();
  await page.unroute(home);
  await page.clock.fastForward(30_001);
  await expect(notice).toBeHidden();
  await expect(other).toBeVisible();
});

test("Home can hide, undo and restore a title, recovering failed writes and clearing denied data", async ({
  server,
  admin,
  page,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", ["Film.mp4"]);
  const [film] = await server.items(token, library.id);
  await server.api(`/items/${film?.id}/watch-state`, {
    token,
    method: "PUT",
    body: { positionSeconds: 5, completed: false },
  });
  const visibility = "**/api/v1/home/continue-watching";
  const hide = page.getByRole("button", { name: "Hide Film from Continue watching" });
  const card = page.getByRole("article").filter({ has: hide });
  const undo = page.getByRole("button", { name: "Undo" });
  const heading = page.getByRole("heading", { name: "Continue watching" });
  await signIn(page, server);
  await page.route(visibility, (route) => route.fulfill({ status: 503 }), { times: 1 });
  await hide.press("Enter");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(hide).toBeVisible();
  await page.route("**/api/v1/home", (route) => route.fulfill({ status: 503 }));
  await page.getByRole("button", { name: "Try again" }).press("Enter");
  await expect(undo).toBeFocused();
  await expect(page.getByRole("status").filter({ hasText: "refresh Home" })).toBeVisible();
  await expect(heading).toBeHidden();
  await page.unroute("**/api/v1/home");
  await undo.press("Enter");
  await expect(hide).toBeVisible();

  await card.hover();
  await hide.click();
  await expect(undo).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Play Film" })).toHaveCount(1);
  await expect(heading).toBeHidden();
  await page.getByRole("button", { name: /^Film/ }).press("Enter");
  const more = page.getByRole("button", { name: "More options for Film" });
  await more.press("Enter");
  await page.getByRole("menuitem", { name: "Movie settings" }).press("Enter");
  const settings = page.getByRole("dialog", { name: "Movie settings" });
  await expect(settings).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await more.press("Enter");
  await page.getByRole("menuitem", { name: "Restore to Continue watching" }).press("Enter");
  await page.getByRole("link", { name: "Home" }).click();
  await expect(hide).toBeVisible();
  await page.route(visibility, (route) => route.fulfill({ status: 403 }));
  await card.hover();
  await hide.click();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Play Film" })).toHaveCount(0);
});

test("Home discards cached shelves when access is denied and respects session expiry", async ({
  server,
  admin,
  page,
}) => {
  await server.library(admin.accessToken, "movies", ["Private.mp4"]);
  await signIn(page, server);
  const film = page.getByRole("button", { name: "Play Private" });
  await expect(film).toBeVisible();
  await page.getByRole("link", { name: /^Search/ }).click();
  let status = 403;
  await page.route("**/api/v1/home", (route) => route.fulfill({ status }));
  await page.getByRole("link", { name: "Home" }).click();
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  await expect(film).toHaveCount(0);

  status = 503;
  const failed = page.waitForResponse("**/api/v1/home");
  await retry.click();
  await failed;
  await expect(retry).toBeEnabled();
  await expect(film).toHaveCount(0);

  status = 401;
  await retry.click();
  await expect(page.getByLabel("Username")).toBeVisible();
});

test("browser error guard distinguishes handled network errors from uncaught exceptions and rejections", async ({
  browser,
  server,
}) => {
  const context = await browser.newContext();
  try {
    const errors = await collectBrowserErrors(context);
    const page = await context.newPage();
    await page.goto(`${server.origin}health/ready`);
    await page.route("**/guard-network", (route) => route.abort("connectionreset"));
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const box = document.body.appendChild(document.createElement("div"));
          const observer = new ResizeObserver(() => {
            box.style.height = `${box.offsetHeight + 1}px`;
          });
          window.addEventListener("error", (event) => {
            if (!event.message.startsWith("ResizeObserver loop")) return;
            observer.disconnect();
            resolve();
          });
          observer.observe(box);
        }),
    );
    await page.evaluate(async () => {
      await fetch("/guard-network").catch(() => undefined);
      await Promise.reject(new Error("handled rejection")).catch(() => undefined);
      queueMicrotask(() => {
        throw new Error("uncaught exception control");
      });
      void Promise.reject(new Error("unhandled rejection control"));
    });
    await expect
      .poll(() => errors)
      .toEqual([
        expect.stringContaining("uncaught exception control"),
        expect.stringContaining("unhandled rejection control"),
      ]);
  } finally {
    await context.close();
  }
});

for (const failure of ["invalid-media", "load-timeout", "network-error"] as const)
  test(`browser ${failure} ends visibly and releases the playback session`, async ({
    server,
    admin,
    page,
  }) => {
    const library = await server.library(admin.accessToken, "movies", ["Film.mp4"]);
    await signIn(page, server);
    await page.clock.install();
    let requested = false;
    const release = Promise.withResolvers<void>();
    await page.route("**/api/v1/media/**", async (route) => {
      requested = true;
      if (failure === "load-timeout") {
        await release.promise;
        await route.abort().catch(() => {});
      } else if (failure === "network-error") await route.abort("connectionreset");
      else await route.fulfill({ status: 200, contentType: "video/mp4", body: "not a media file" });
    });
    try {
      await page.goto(`${server.origin}web/library/${library.id}`);
      await page
        .getByRole("button", { name: "Play Film", exact: true })
        .first()
        .click({ force: true });
      await expect.poll(() => requested).toBe(true);
      if (failure === "load-timeout") await page.clock.fastForward(20_001);
      await expect(page.getByText("Playback failed", { exact: true })).toBeVisible();
      const db = openDatabase(server.databasePath, { readOnly: true });
      try {
        await expect
          .poll(
            () =>
              db
                .prepare(
                  "SELECT count(*) AS count FROM playback_sessions WHERE closed_at_ms IS NULL",
                )
                .get()?.count,
          )
          .toBe(0);
      } finally {
        db.close();
      }
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();
    } finally {
      release.resolve();
    }
  });

test("autoplay refusal waits for a user gesture and then plays real media", async ({
  server,
  admin,
  page,
}) => {
  const library = await server.library(admin.accessToken, "movies", ["Film.mp4"]);
  await page.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    let refused = false;
    HTMLMediaElement.prototype.play = function () {
      if (!refused) {
        refused = true;
        return Promise.reject(new DOMException("Gesture required", "NotAllowedError"));
      }
      return play.call(this);
    };
  });
  await signIn(page, server);
  await page.goto(`${server.origin}web/library/${library.id}`);
  await page.getByRole("button", { name: "Play Film", exact: true }).first().click({ force: true });
  await expect(page.getByRole("region", { name: "Media player" })).toHaveAttribute(
    "data-status",
    "blocked",
  );
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(page.getByRole("region", { name: "Media player" })).toHaveAttribute(
    "data-status",
    "ready",
  );
  await playing(page);
});

test("navigation cancels a loading movie without letting its late network response overwrite the successor", async ({
  server,
  admin,
  page,
}) => {
  const library = await server.library(admin.accessToken, "movies", ["Film.mp4", "Other.mp4"]);
  await signIn(page, server);
  let held = false;
  const release = Promise.withResolvers<void>();
  await page.route("**/api/v1/media/**", async (route) => {
    if (!held) {
      held = true;
      await release.promise;
    }
    await route.continue().catch(() => {});
  });
  try {
    await page.goto(`${server.origin}web/library/${library.id}`);
    await page
      .getByRole("button", { name: "Play Film", exact: true })
      .first()
      .click({ force: true });
    await expect.poll(() => held).toBe(true);
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await page
      .getByRole("button", { name: "Play Other", exact: true })
      .first()
      .click({ force: true });
    await playing(page);
    release.resolve();
    await expect(page.getByRole("region", { name: "Media player" })).toContainText("Other");
    const db = openDatabase(server.databasePath, { readOnly: true });
    try {
      await expect
        .poll(
          () =>
            db
              .prepare("SELECT count(*) AS count FROM playback_sessions WHERE closed_at_ms IS NULL")
              .get()?.count,
        )
        .toBe(1);
    } finally {
      db.close();
    }
  } finally {
    release.resolve();
  }
});

test("a stalled progress save does not delay local pause and playback stops after saving", async ({
  server,
  admin,
  page,
}) => {
  const library = await server.library(admin.accessToken, "movies", ["Film.mp4"]);
  await signIn(page, server);
  await openMovie(page, server, library.id);
  let requested = false;
  const release = Promise.withResolvers<void>();
  await page.route("**/playback/sessions/*/progress", async (route) => {
    requested = true;
    await release.promise;
    await route.continue().catch(() => {});
  });
  try {
    await pause(page);
    await expect.poll(() => requested).toBe(true);
    release.resolve();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();
  } finally {
    release.resolve();
  }
});

test("expired playback is reopened after the tab resumes and retains its last position", async ({
  server,
  admin,
  page,
}) => {
  const library = await server.library(admin.accessToken, "movies", ["Film.mp4"]);
  await signIn(page, server);
  await openMovie(page, server, library.id);
  await pause(page);
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(
      () =>
        page
          .locator("video")
          .evaluate((video: HTMLVideoElement) => !video.seeking && video.currentTime >= 5),
      often,
    )
    .toBe(true);
  const before = await page.locator("video").evaluate((video: HTMLVideoElement) => ({
    src: video.currentSrc,
    position: video.currentTime,
  }));
  const db = openDatabase(server.databasePath);
  try {
    const old = db.prepare("SELECT id FROM playback_sessions WHERE closed_at_ms IS NULL").get()?.id;
    db.exec(
      "UPDATE playback_sessions SET started_at_ms = 1, last_seen_at_ms = 1, expires_at_ms = 2 WHERE closed_at_ms IS NULL",
    );
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
    );
    await expect
      .poll(
        () =>
          db
            .prepare(
              "SELECT id FROM playback_sessions WHERE closed_at_ms IS NULL AND expires_at_ms > ?",
            )
            .get(Date.now())?.id,
      )
      .toEqual(expect.any(String));
    expect(
      db
        .prepare(
          "SELECT id FROM playback_sessions WHERE closed_at_ms IS NULL AND expires_at_ms > ?",
        )
        .get(Date.now())?.id,
    ).not.toBe(old);
    await expect
      .poll(
        () =>
          page
            .locator("video")
            .evaluate(
              (video: HTMLVideoElement, previous: { src: string; position: number }) =>
                video.currentSrc !== "" &&
                video.currentSrc !== previous.src &&
                video.readyState >= 1 &&
                !video.seeking &&
                video.paused &&
                Math.abs(video.currentTime - previous.position) < 1,
              before,
            ),
        often,
      )
      .toBe(true);
    await expect(page.getByRole("region", { name: "Media player" })).toHaveAttribute(
      "data-status",
      "ready",
    );
  } finally {
    db.close();
  }
});

test("library choices reach unloaded titles, survive Back and reload, and keep pages on retry", async ({
  server,
  admin,
  page,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", ["Zulu (2020).mp4"]);
  const [movie] = await server.items(token, library.id);
  await server.api(`/items/${movie?.id}/metadata`, {
    token,
    method: "PATCH",
    body: { genres: ["Mystery"], communityRating: 8 },
  });
  const db = openDatabase(server.databasePath);
  try {
    const insert =
      db.prepare(`INSERT INTO catalog_items (id, library_id, kind, title, sort_title, added_at_ms, updated_at_ms)
      VALUES (?, ?, 'movie', ?, ?, 1, 1)`);
    for (let i = 0; i < 50; i++)
      insert.run(crypto.randomUUID(), library.id, `Film ${i}`, `film ${i}`);
  } finally {
    db.close();
  }
  await signIn(page, server);
  const more = "**/api/v1/items?*cursor=*";
  await page.route(more, (route) => route.abort("connectionreset"));
  await page.goto(`${server.origin}web/library/${library.id}`);
  const titles = page.locator(".media-grid .media-card-title");
  await expect(titles).toHaveCount(50);
  const genre = page.getByRole("combobox", { name: /Genre/ });
  await genre.press("Enter");
  await page.getByRole("option", { name: "Mystery" }).click();
  await expect(titles).toHaveText(["Zulu"]);
  const sort = page.getByRole("combobox", { name: /Sort by/ });
  await sort.press("Enter");
  await expect(page.getByRole("option", { name: "Title" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(page.getByRole("option", { name: "Rating" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(sort).toHaveText("Rating");
  await page.getByRole("checkbox", { name: "Unwatched" }).press("Space");
  await page.reload();
  await expect(titles).toHaveText(["Zulu"]);
  await expect(sort).toHaveText("Rating");
  await expect(page.getByRole("checkbox", { name: "Unwatched" })).toBeChecked();
  const availability = page.getByRole("combobox", { name: /Availability/ });
  await availability.click();
  await page.getByRole("option", { name: "Unavailable" }).click();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(titles.first()).toHaveText("Zulu");
  await expect(sort).toHaveText("Rating");
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(titles.first()).toHaveText("Film 0");
  await titles.last().scrollIntoViewIfNeeded();
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  await expect(titles).toHaveCount(50);
  await page.unroute(more);
  await page.route(more, (route) => route.fulfill({ status: 403 }));
  await retry.click();
  await expect(titles).toHaveCount(0);
  await page.unroute(more);
  await retry.click();
  await expect(titles).toHaveCount(51);
  await titles.last().click();
  await expect(page).toHaveURL(new RegExp(`/item/${movie?.id}$`));
  await page.goBack();
  await expect(titles.last()).toHaveText("Zulu");
  await expect(titles.last()).toBeInViewport();
});

test("server health hides stale activity after a failed refresh and recovers on retry", async ({
  server,
  admin,
  page,
}) => {
  const library = await server.library(admin.accessToken, "movies", ["Film.mp4"]);
  const [film] = await server.items(admin.accessToken, library.id);
  const session = await server.play(admin.accessToken, film?.id ?? "");
  await page.clock.install();
  await signIn(page, server);
  await page.getByRole("link", { name: "Server health" }).click();
  const playback = page.getByRole("region", { name: "Active playback" });
  await expect(playback).toContainText("Film");
  const path = "**/api/v1/admin/health";
  await page.route(path, (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.clock.fastForward(15_001);
  await expect(page.getByRole("status")).toContainText("unavailable");
  await expect(playback).toHaveCount(0);
  await server.api(`/playback/sessions/${session.sessionId}`, {
    token: admin.accessToken,
    method: "DELETE",
  });
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(playback).toBeVisible();
  await expect(playback).not.toContainText("Film");
  await page.getByRole("link", { name: "Home" }).click();
  await expect(playback).toHaveCount(0);
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  await page.clock.fastForward(30_001);
  expect(requests).not.toContain("/api/v1/admin/health");
});
