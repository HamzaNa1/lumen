import type { Locator, Page } from "@playwright/test";
import { expect, password, type Server } from "./server";

export async function signIn(page: Page, server: Pick<Server, "origin">, username = "admin") {
  await page.goto(`${server.origin}web/`);
  await expect(page.getByLabel("Username")).toBeVisible();
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();
}
/** Opens the settings dialog from the account menu, at one of its categories. */
export async function openSettings(page: Page, category = "Playback") {
  await page.locator(".account-trigger").click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings
    .getByRole("navigation", { name: "Settings" })
    .getByRole("button", { name: category, exact: true })
    .click();
  await expect(settings.getByRole("heading", { name: category, exact: true })).toBeVisible();
  return settings;
}

/** Polls playback state often: it changes within frames, and the default backoff overshoots. */
export const often = { intervals: [50] };

/** The value a settings row shows beside its label. */
export const settingsValue = (settings: Locator, label: string): Locator =>
  settings
    .locator(".settings-row")
    .filter({ has: settings.page().getByText(label, { exact: true }) })
    .locator(".settings-row-value");

/** Opens the player's playback info panel from its settings menu. */
export async function openPlaybackInfo(page: Page): Promise<Locator> {
  await page.mouse.move(300, 300);
  const settings = page.getByRole("button", { name: "Playback settings", exact: true });
  if ((await settings.getAttribute("aria-expanded")) !== "true") await settings.click();
  await page.getByRole("button", { name: "Playback info", exact: true }).click();
  const info = page.getByRole("complementary", { name: "Playback info" });
  await expect(info.locator("dl").first()).toBeVisible();
  return info;
}

/** The value a playback info row shows beside its label. */
export const playbackInfoValue = (info: Locator, label: string): Locator =>
  info
    .locator("dl > div")
    .filter({ has: info.page().getByText(label, { exact: true }) })
    .locator("dd");

export async function playing(page: Page) {
  const player = page.getByRole("region", { name: "Media player" });
  await expect.poll(() => player.getAttribute("data-status"), often).toMatch(/ready|blocked/);
  if ((await player.getAttribute("data-status")) === "blocked")
    await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(player).toHaveAttribute("data-status", "ready");
  let sample = await page.locator("video").evaluate((video: HTMLVideoElement) => ({
    source: video.currentSrc,
    position: video.currentTime,
  }));
  await expect
    .poll(async () => {
      const current = await page.locator("video").evaluate((video: HTMLVideoElement) => ({
        source: video.currentSrc,
        position: video.currentTime,
      }));
      if (current.source !== sample.source) {
        sample = current;
        return false;
      }
      return current.position > sample.position + 0.1;
    }, often)
    .toBe(true);
}
/** Presses Play on each title in turn, from the library down: a show or season opens, the last plays. */
export async function startPlayback(
  page: Page,
  server: Pick<Server, "origin">,
  libraryId: string,
  titles: readonly string[],
) {
  await page.goto(`${server.origin}web/library/${libraryId}`);
  for (const title of titles)
    await page
      .getByRole("button", { name: `Play ${title}`, exact: true })
      .first()
      .click();
}
export async function openMovie(
  page: Page,
  server: Pick<Server, "origin">,
  libraryId: string,
  title = "Film",
) {
  await startPlayback(page, server, libraryId, [title]);
  await playing(page);
}
export async function pause(page: Page) {
  await page.mouse.move(300, 300);
  await page.getByRole("button", { name: "Pause playback" }).last().click();
  await expect
    .poll(() => page.locator("video").evaluate((video: HTMLVideoElement) => video.paused), often)
    .toBe(true);
}

// A media element can report the target time before the seek has finished.
export const pausedPosition = (page: Page) =>
  page
    .locator("video")
    .evaluate((video: HTMLVideoElement) =>
      video.paused && !video.seeking ? video.currentTime : Number.NaN,
    );

export async function seekToStart(page: Page) {
  await page.getByRole("slider", { name: "Playback position" }).press("Home");
  await expect.poll(() => pausedPosition(page), often).toBe(0);
}
