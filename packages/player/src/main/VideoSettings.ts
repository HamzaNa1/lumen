import { join } from "node:path";
import { app, type BrowserWindow, powerMonitor } from "electron";
import type { OpenSettings } from "./Settings";
import { openVideoSettings, supportsSuperResolution } from "./SuperResolution";

async function detect(openSettings: OpenSettings) {
  if (
    process.platform !== "win32" ||
    app.commandLine.hasSwitch("disable_vp_super_resolution") ||
    app.commandLine.hasSwitch("disable_vp_scaling") ||
    app.commandLine.hasSwitch("disable_direct_composition_video_overlays")
  )
    return null;
  const gpu = await app.getGPUInfo("complete");
  if (
    !supportsSuperResolution(process.platform, gpu) ||
    !app.getGPUFeatureStatus().gpu_compositing.startsWith("enabled")
  )
    return null;
  return openVideoSettings(join(app.getPath("userData"), "video-settings.json"), openSettings);
}

export function videoSettings(window: BrowserWindow, openSettings: OpenSettings) {
  const available = detect(openSettings).catch(() => null);
  const refresh = async () => {
    const store = await available;
    if (store && !window.isDestroyed())
      window.webContents.send(
        "player:allow-super-resolution",
        store.current.superResolution && !powerMonitor.isOnBatteryPower(),
      );
  };
  window.webContents.on("did-finish-load", refresh);
  powerMonitor.on("on-ac", refresh);
  powerMonitor.on("on-battery", refresh);
  window.once("closed", () => {
    powerMonitor.off("on-ac", refresh);
    powerMonitor.off("on-battery", refresh);
  });
  return {
    enabled: async () => (await available)?.current.superResolution ?? null,
    setEnabled: async (enabled: boolean) => {
      const store = await available;
      if (!store) throw new Error("This device cannot upscale video");
      const previous = store.current;
      store.set({ superResolution: enabled });
      if (!(await store.saved())) {
        store.set(previous);
        throw new Error("Could not save video settings");
      }
      await refresh();
      return enabled;
    },
  };
}
