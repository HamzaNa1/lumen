import type { PlaybackDiagnosticEvent } from "@lumen/client";
import type {
  NativeAudioRuntime,
  PlaybackRuntime,
  SuperResolutionRuntime,
  Unsubscribe,
} from "@lumen/client/runtime";
import type { StartedSession, SubtitleCue } from "./playback";

export interface PlayerBridge
  extends Omit<
    PlaybackRuntime,
    "allowPlayback" | "mountSurface" | "nativeAudio" | "start" | "stop"
  > {
  readonly start: (...args: Parameters<PlaybackRuntime["start"]>) => Promise<StartedSession | null>;
  readonly stop: () => Promise<unknown>;
  readonly onSubtitle: (callback: (cue: SubtitleCue | null) => void) => Unsubscribe;
  readonly surface: (ready: boolean) => Promise<unknown>;
  readonly audioOutput: NativeAudioRuntime["output"];
  readonly timeline: () => Promise<ReadonlyArray<PlaybackDiagnosticEvent>>;
}

export interface PlayerApi {
  readonly player: PlayerBridge;
  readonly superResolution: SuperResolutionRuntime;
}
