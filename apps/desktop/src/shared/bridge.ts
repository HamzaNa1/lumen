import type { PlaybackDiagnosticEvent } from "@lumen/client";
import type {
  AccountsRuntime,
  AdminRuntime,
  AppUpdatesRuntime,
  CatalogRuntime,
  ClientVersions,
  DownloadsRuntime,
  ServerRoutesRuntime,
  SuperResolutionRuntime,
  TrackSettingsRuntime,
  Unsubscribe,
  WatchRuntime,
} from "@lumen/client/runtime";
import type {
  AudioOutput,
  FrameStep,
  IpcPlayerSurfaceBounds,
  MusicStart,
  PlaybackInfo,
  PlayerAction,
  PlayerDisplay,
  PlayerState,
  TrackKind,
} from "@lumen/contracts";

/**
 * What the preload script exposes to the renderer as `window.lumen`. Catalog, administration and
 * watch groups have the shapes the shared application asks for; the player adds what only a native
 * window needs: where the video surface sits, and messages to and from the controls window.
 */
export interface DesktopBridge {
  readonly versions: () => Promise<ClientVersions>;
  readonly watch: WatchRuntime;
  readonly trackSettings: TrackSettingsRuntime;
  readonly accounts: Pick<
    AccountsRuntime,
    "list" | "discoverServer" | "connect" | "activate" | "cancelActivate" | "remove" | "onChange"
  >;
  readonly routes: ServerRoutesRuntime;
  readonly library: Omit<CatalogRuntime, "libraries"> & {
    readonly list: CatalogRuntime["libraries"];
  };
  readonly admin: AdminRuntime;
  readonly downloads: DownloadsRuntime;
  readonly player: {
    readonly startMusic: (input: MusicStart) => Promise<void>;
    readonly stopMusic: () => Promise<void>;
    readonly inline: boolean;
    readonly onFailure: (callback: (message: string) => void) => Unsubscribe;
    readonly resetTrack: (sessionId: string, kind: TrackKind) => Promise<PlayerState>;
    readonly retryTrackMemory: (sessionId: string) => Promise<PlayerState>;
    readonly dismissTrackMemoryError: (sessionId: string) => Promise<PlayerState>;
    readonly start: (
      itemId: string,
      startAtSeconds?: number,
      title?: string,
      replaces?: string,
    ) => Promise<unknown>;
    readonly pause: (sessionId: string, paused: boolean) => Promise<PlayerState>;
    readonly seek: (sessionId: string, positionSeconds: number) => Promise<PlayerState>;
    readonly frameStep: (sessionId: string, step: FrameStep) => Promise<PlayerState>;
    readonly volume: (sessionId: string, volume: number, muted: boolean) => Promise<PlayerState>;
    readonly surface: (bounds: IpcPlayerSurfaceBounds | null) => Promise<unknown>;
    readonly selectAudio: (sessionId: string, streamId: string) => Promise<PlayerState>;
    readonly selectQuality: (sessionId: string, choice: string) => Promise<PlayerState>;
    readonly selectSubtitle: (sessionId: string, streamId: string | null) => Promise<PlayerState>;
    readonly audioOutput: (sessionId: string, output: AudioOutput) => Promise<PlayerState>;
    readonly info: (sessionId: string) => Promise<PlaybackInfo>;
    readonly state: () => Promise<PlayerState | null>;
    readonly timeline: () => Promise<ReadonlyArray<PlaybackDiagnosticEvent>>;
    readonly display: (display: PlayerDisplay) => Promise<void>;
    readonly displayState: () => Promise<PlayerDisplay | null>;
    readonly overlayAction: (action: PlayerAction) => Promise<void>;
    readonly fullscreen: (enabled: boolean) => Promise<boolean>;
    readonly fullscreenState: () => Promise<boolean>;
    readonly stop: () => Promise<unknown>;
    readonly onState: (callback: (state: PlayerState | null) => void) => Unsubscribe;
    readonly onDisplay: (callback: (display: PlayerDisplay) => void) => Unsubscribe;
    readonly onOverlayAction: (callback: (action: PlayerAction) => void) => Unsubscribe;
    readonly onFullscreenChange: (callback: (fullscreen: boolean) => void) => Unsubscribe;
  };
  readonly updates: AppUpdatesRuntime;
  readonly superResolution: SuperResolutionRuntime;
}

declare global {
  interface Window {
    readonly lumen: DesktopBridge;
  }
}
