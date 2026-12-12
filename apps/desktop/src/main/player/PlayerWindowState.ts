import type { BrowserWindow } from "electron";

export const broadcastPlayerFullscreen = (parent: BrowserWindow): (() => void) => {
  const changed = (fullscreen: boolean): void => {
    if (parent.isDestroyed()) return;
    parent.webContents.send("player:fullscreen-state", fullscreen);
  };
  // Windows emits these events before isFullScreen() reflects the new state.
  const entered = (): void => changed(true);
  const left = (): void => changed(false);
  const dispose = (): void => {
    parent.off("enter-full-screen", entered);
    parent.off("leave-full-screen", left);
    parent.off("closed", dispose);
  };
  parent.on("enter-full-screen", entered);
  parent.on("leave-full-screen", left);
  parent.once("closed", dispose);
  return dispose;
};

/** Serialize transitions: macOS ignores a fullscreen request made while another one animates. */
export const playerFullscreen = (
  parent: BrowserWindow,
): ((enabled: boolean) => Promise<boolean>) => {
  let pending: Promise<boolean> = Promise.resolve(parent.isFullScreen());
  return (enabled) => {
    pending = pending
      .catch(() => false)
      .then(async () => {
        // Cocoa must finish its delegate callback before another transition.
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (parent.isDestroyed()) throw new Error("The player window is closed");
        if (parent.isFullScreen() === enabled) return enabled;
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            parent.off("enter-full-screen", completed);
            parent.off("leave-full-screen", completed);
            parent.off("closed", closed);
          };
          const completed = () => {
            setImmediate(() => {
              cleanup();
              resolve();
            });
          };
          const closed = () => {
            cleanup();
            reject(new Error("The player window is closed"));
          };
          if (enabled) parent.once("enter-full-screen", completed);
          else parent.once("leave-full-screen", completed);
          parent.once("closed", closed);
          try {
            parent.setFullScreen(enabled);
          } catch (error) {
            cleanup();
            reject(error);
          }
        });
        return enabled;
      });
    return pending;
  };
};
