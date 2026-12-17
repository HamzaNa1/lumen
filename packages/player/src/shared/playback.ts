import type { MediaCommand, PlayerSession } from "@lumen/contracts";

export type SubtitleCue = Extract<MediaCommand, { kind: "cue" }>;
export type StartedSession = Omit<PlayerSession, "grantToken">;

export const PLAYBACK_AHEAD_SECONDS = 60;
export const BACK_BUFFER_SECONDS = 60;
export const SUBTITLE_HISTORY_SECONDS = 30;
