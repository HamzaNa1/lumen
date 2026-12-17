import { join } from "node:path";
import { app, type BrowserWindow } from "electron";
import { AudioSettingsStore } from "./AudioSettingsStore";
import { type ActivePlayback, type HandlePlayerRequest, registerPlayerHandlers } from "./ipc";
import { MediaElement } from "./MediaElement";
import type { MediaStore } from "./media";
import { PlaybackBridge } from "./PlaybackBridge";
import {
  PlayerController,
  type PlayerControllerOptions,
  startNativePlayer,
} from "./PlayerController";
import type { OpenSettings } from "./Settings";

export { ffmpegVersion } from "./Decoder";
export { type PlaybackClient, withOfflineFallback } from "./PlaybackClient";

export type DesktopPlayer = Awaited<ReturnType<typeof openPlayer>>;

export async function openPlayer({
  window,
  store,
  openSettings,
  onProgress,
}: {
  window: BrowserWindow;
  store: MediaStore;
  openSettings: OpenSettings;
  onProgress: NonNullable<PlayerControllerOptions["onProgress"]>;
}) {
  const audioSettings = await AudioSettingsStore.open(
    join(app.getPath("userData"), "audio-settings.json"),
    openSettings,
  );
  const bridge = new PlaybackBridge(store.fetchImpl);
  await bridge.listen();
  const player = new PlayerController({
    bridge,
    element: new MediaElement(window.webContents),
    audioSettings,
    store,
    onProgress,
    onState: (state) => {
      if (!window.isDestroyed()) window.webContents.send("player:state", state);
    },
  });
  player.on("failure", (message: string) => {
    if (!window.isDestroyed()) window.webContents.send("player:failure", message);
  });
  window.webContents.once("did-finish-load", () => {
    window.once("closed", startNativePlayer(player));
  });
  let closingPlayback: Promise<void> | null = null;
  const stopBeforeClose = (): Promise<void> => {
    if (closingPlayback !== null) return closingPlayback;
    if (player.getState() === null) return Promise.resolve();
    const stopping = player.stop().catch((cause: unknown) => {
      console.error("Failed to stop playback during app close", cause);
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const waiting = Promise.race([
      stopping,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, 1_000);
      }),
    ]).finally(() => {
      if (timeout !== undefined) clearTimeout(timeout);
      closingPlayback = null;
    });
    closingPlayback = waiting;
    return waiting;
  };

  let closingWindow = false;
  window.on("close", (event) => {
    if (closingWindow) {
      event.preventDefault();
      return;
    }
    if (player.getState() == null) return;
    event.preventDefault();
    closingWindow = true;
    void stopBeforeClose().finally(() => window.destroy());
  });
  const stop = () => {
    void player.stop().catch((cause: unknown) => console.error("Failed to stop playback", cause));
  };
  window.once("closed", stop);

  return {
    registerHandlers: (handle: HandlePlayerRequest, activePlayback: ActivePlayback) =>
      registerPlayerHandlers(window, player, openSettings, handle, activePlayback),
    nowPlaying: () => player.nowPlaying(),
    stop: () => player.stop(),
    stopBeforeClose,
    close: () => {
      stop();
      void bridge.close();
    },
  };
}
