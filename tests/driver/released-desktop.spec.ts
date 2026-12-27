// Runs inside the released Electron checkout, against the candidate's isolated server.
import {
  closeDesktop,
  connectDesktop,
  expect,
  launchDesktop,
  mainDesktopPage,
  test,
} from "./support/desktop";

test("released desktop", async () => {
  const {
    LUMEN_TEST_PROFILE: profile,
    LUMEN_TEST_ORIGIN: origin,
    LUMEN_TEST_ITEM: item,
    LUMEN_TEST_CASE: scenario,
  } = process.env;
  if (!profile || !origin || !item) throw new Error("Missing isolated desktop fixture");
  const app = await launchDesktop(profile, false, {
    LUMEN_E2E_MEDIA_CHUNK_BYTES: "65536",
    LUMEN_E2E_MEDIA_SEGMENT_BYTES: "1048576",
  });
  try {
    const page = await mainDesktopPage(app);
    await connectDesktop(page, { origin });
    if (scenario === "downloads") {
      await page.evaluate((id) => window.lumen.downloads.add([id]), item);
      await expect
        .poll(() => page.evaluate(() => window.lumen.downloads.state()))
        .toMatchObject({ entries: [{ itemId: item, status: "completed" }] });
    } else if (scenario === "playback") {
      await page.getByRole("link", { name: "movies", exact: true }).click();
      await page.getByRole("button", { name: "Play Film", exact: true }).first().click();
      const state = () => page.evaluate(() => window.lumen.player.state());
      await expect.poll(state).toMatchObject({ itemId: item, paused: false });
      const sessionId = (await state())?.sessionId;
      if (!sessionId) throw new Error("Missing playback session");
      await page.evaluate(async (id) => {
        await window.lumen.player.pause(id, true);
        await window.lumen.player.seek(id, 5);
      }, sessionId);
      await expect.poll(state).toMatchObject({ paused: true, positionSeconds: 5 });
      await page.evaluate(() => window.lumen.player.stop());
      await expect.poll(state).toBeNull();
    } else {
      throw new Error("Unknown released desktop scenario");
    }
  } finally {
    await closeDesktop(app);
  }
});
