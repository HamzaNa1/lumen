import type { ElectronApplication, Page } from "@playwright/test";

export interface WireEntry {
  id: number;
  generation: number;
  command: string;
  paused?: boolean;
  speed?: number;
  outcome: string;
  error: string | null;
}

type Mode =
  | "hold-speed"
  | "fail-speed"
  | "hold-sample"
  | "hold-stop"
  | "hold-unpause"
  | "hold-pause-request";
interface Wire {
  crash(contents: unknown): void;
  arm(mode: Mode, speed?: number): number;
  snapshot(): { captured: WireEntry | null; commands: WireEntry[]; expired: number[] };
  release(): void;
}
type MainGlobal = typeof globalThis & { __lumenMediaWire: Wire };
export function mediaWire(app: ElectronApplication, page: Page) {
  const video = page.locator("video");
  const speed = () => video.evaluate((v: HTMLVideoElement) => v.playbackRate);
  const arm = (mode: Mode, rate?: number) =>
    app.evaluate(
      (_electron, { mode, rate }) => (globalThis as MainGlobal).__lumenMediaWire.arm(mode, rate),
      { mode, rate },
    );
  return {
    arm,
    speed,
    crash: () =>
      app.evaluate(({ BrowserWindow }) =>
        (globalThis as MainGlobal).__lumenMediaWire.crash(
          BrowserWindow.getAllWindows()[0]?.webContents,
        ),
      ),
    snapshot: () => app.evaluate(() => (globalThis as MainGlobal).__lumenMediaWire.snapshot()),
    release: () => app.evaluate(() => (globalThis as MainGlobal).__lumenMediaWire.release()),
    position: () => video.evaluate((v: HTMLVideoElement) => v.currentTime),
    unload: () =>
      video.evaluate((v: HTMLVideoElement) => {
        v.removeAttribute("src");
        v.load();
      }),
    async disturb(mode: "hold-speed" | "fail-speed", targetSeconds: number, rate?: number) {
      const now = Date.now();
      // Start behind the group so time spent decoding the seek cannot erase the drift.
      // When reversing a correction, leave a little more room for that decode time.
      const expectedSpeed = rate ?? ((await speed()) > 1 ? 0.99 : 1.01);
      const afterId = await arm(mode, expectedSpeed);
      await video.evaluate(
        (v: HTMLVideoElement, { now, targetSeconds, expectedSpeed }) =>
          new Promise<void>((resolve) => {
            v.addEventListener("seeked", () => resolve(), { once: true });
            v.currentTime =
              targetSeconds + (Date.now() - now) / 1000 + (expectedSpeed < 1 ? 0.7 : -0.4);
          }),
        { now, targetSeconds, expectedSpeed },
      );
      return { afterId, expectedSpeed };
    },
  };
}
