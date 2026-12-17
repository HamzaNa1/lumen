import { Schema } from "effect";
import type { Dimensions } from "./models.ts";
import { UtcMillis, Uuid } from "./schemas/common.ts";

export const IpcLogin = Schema.Struct({
  _tag: Schema.Literal("auth.login"),
  username: Schema.String.check(Schema.isMinLength(1)),
  password: Schema.String.check(Schema.isMinLength(1)),
  platformDeviceId: Schema.NullOr(Schema.String),
  nowMs: UtcMillis,
});
export type IpcLogin = Schema.Schema.Type<typeof IpcLogin>;

export const IpcLogout = Schema.Struct({
  _tag: Schema.Literal("auth.logout"),
  sessionId: Uuid,
  nowMs: UtcMillis,
});
export type IpcLogout = Schema.Schema.Type<typeof IpcLogout>;

export const IpcSearchCatalog = Schema.Struct({
  _tag: Schema.Literal("catalog.search"),
  query: Schema.String.check(Schema.isMinLength(1)),
  libraryId: Schema.NullOr(Uuid),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type IpcSearchCatalog = Schema.Schema.Type<typeof IpcSearchCatalog>;

export const IpcStartPlayback = Schema.Struct({
  _tag: Schema.Literal("playback.start"),
  trackId: Schema.NullOr(Uuid),
  nowMs: UtcMillis,
  expiresAtMs: UtcMillis,
});
export type IpcStartPlayback = Schema.Schema.Type<typeof IpcStartPlayback>;

export const IpcPlaybackProgress = Schema.Struct({
  _tag: Schema.Literal("playback.progress"),
  trackId: Uuid,
  positionMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  durationMs: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  nowMs: UtcMillis,
});
export type IpcPlaybackProgress = Schema.Schema.Type<typeof IpcPlaybackProgress>;

export const IpcLibrarySearch = Schema.Struct({
  query: Schema.String,
  libraryId: Schema.NullOr(Schema.String),
  cursor: Schema.NullOr(Schema.String),
});

export const IpcRequest = Schema.Union([
  IpcLogin,
  IpcLogout,
  IpcSearchCatalog,
  IpcStartPlayback,
  IpcPlaybackProgress,
]);
export type IpcRequest = Schema.Schema.Type<typeof IpcRequest>;

export type MediaCommand =
  | { kind: "supports"; type: string; fragmented: boolean }
  | {
      kind: "load";
      url: string;
      position: number;
      adaptive: boolean;
      fragmentType: string | null;
      expectVideo: boolean;
      measureFrames: boolean;
      hdr: boolean;
      volume: number;
      muted: boolean;
      speed: number;
    }
  | { kind: "detach" }
  | { kind: "reattach"; url: string; position: number }
  | { kind: "audio"; index: number; count: number }
  | { kind: "pause"; paused: boolean }
  | { kind: "volume"; volume: number; muted: boolean }
  | { kind: "seek"; position: number; bufferedOnly?: boolean }
  | { kind: "speed"; speed: number }
  | { kind: "sample"; keepKeyframe?: number | undefined }
  | { kind: "stop" | "info" | "clearSubtitles" }
  | {
      kind: "cue";
      start: number;
      end: number;
      text: string;
      bitmap?: Uint8Array;
      fonts?: Uint8Array[];
      ass?: { header: string; offset: number; fonts: Uint8Array[] };
    };

export interface MediaSample {
  position: number;
  duration: number | null;
  paused: boolean;
  ended: boolean;
  seeking: boolean;
  starved: boolean;
  readyState: number;
  networkState: number;
  speed: number;
  ranges: { startSeconds: number; endSeconds: number }[];
  width: number;
  height: number;
  playerWidth: number;
  playerHeight: number;
  superResolutionTarget: Dimensions | null;
  dropped: number;
  corrupted: number;
  outputFrameRate: number | null;
  estimatedAvSyncSeconds?: number;
  frameRate: number | null;
}

export interface MediaReply {
  generation: number;
  id: number;
  sample: MediaSample | null;
  supported?: boolean;
  error?: "decode" | "network" | "unloaded" | "cancelled" | "unbuffered";
}
