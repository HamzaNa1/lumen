import { Schema } from "effect";
import type { PlayerSession } from "./models.ts";
import { NonEmptyText, Uuid } from "./schemas/common.ts";

export const SubtitleRequest = Schema.Struct({
  trackId: Uuid,
  streamId: Uuid,
  revision: NonEmptyText,
  grant: NonEmptyText,
});
export type SubtitleRequest = Schema.Schema.Type<typeof SubtitleRequest>;

const textCodecs = new Set(["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text"]);
export const isTextSubtitle = (codec: string | null): boolean => textCodecs.has(codec ?? "");

/** Full-file WebVTT for a signed-in viewer's active playback grant. */
export const subtitleUrl = (origin: string, session: PlayerSession, streamId: string): URL => {
  const url = new URL(`${session.streamUrl}/subtitles/${encodeURIComponent(streamId)}`, origin);
  url.searchParams.set("grant", session.grantToken);
  url.searchParams.set("revision", session.media?.revision ?? "");
  return url;
};
