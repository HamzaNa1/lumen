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
  MediaCommand,
  PlaybackInfo,
  PlayerState,
  TrackKind,
} from "@lumen/contracts";

/** The API the preload exposes to the desktop renderer. */
export interface DesktopBridge {
  readonly versions: () => Promise<ClientVersions>;
  readonly watch: WatchRuntime;
  readonly trackSettings: TrackSettingsRuntime;
  readonly superResolution: SuperResolutionRuntime;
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
    readonly onSubtitle: (
      callback: (cue: Extract<MediaCommand, { kind: "cue" }> | null) => void,
    ) => Unsubscribe;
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
    readonly surface: (ready: boolean) => Promise<unknown>;
    readonly selectAudio: (sessionId: string, streamId: string) => Promise<PlayerState>;
    readonly selectQuality: (sessionId: string, choice: string) => Promise<PlayerState>;
    readonly selectSubtitle: (sessionId: string, streamId: string | null) => Promise<PlayerState>;
    readonly audioOutput: (sessionId: string, output: AudioOutput) => Promise<PlayerState>;
    readonly info: (sessionId: string) => Promise<PlaybackInfo>;
    readonly state: () => Promise<PlayerState | null>;
    readonly timeline: () => Promise<ReadonlyArray<PlaybackDiagnosticEvent>>;
    readonly fullscreen: (enabled: boolean) => Promise<boolean>;
    readonly fullscreenState: () => Promise<boolean>;
    readonly stop: () => Promise<unknown>;
    readonly onState: (callback: (state: PlayerState | null) => void) => Unsubscribe;
    readonly onFullscreenChange: (callback: (fullscreen: boolean) => void) => Unsubscribe;
  };
  readonly updates: AppUpdatesRuntime;
}

declare global {
  interface Window {
    readonly lumen: DesktopBridge;
  }
}
