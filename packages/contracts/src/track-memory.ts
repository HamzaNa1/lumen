import { Schema } from "effect";
import type { PlayableStream } from "./models.ts";

export const TrackLanguage = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z]{2,3}(?:-[a-zA-Z]{4})?(?:-(?:[a-zA-Z]{2}|[0-9]{3}))?$/),
  Schema.isMaxLength(35),
);
/** "original", "auto", or a converted height such as "720p". */
export const QualityPreference = Schema.String.check(
  Schema.isPattern(/^(?:original|auto|[1-9][0-9]{2,3}p)$/),
);
export type QualityPreference = Schema.Schema.Type<typeof QualityPreference>;
export const TrackPreferences = Schema.Struct({
  audioLanguage: TrackLanguage,
  subtitleLanguage: Schema.NullOr(TrackLanguage),
  /** Older servers leave it out; they remember no quality. */
  quality: Schema.optional(QualityPreference),
});
export type TrackPreferences = Schema.Schema.Type<typeof TrackPreferences>;
export const TrackPreferencesPatch = Schema.Struct({
  audioLanguage: Schema.optional(TrackLanguage),
  subtitleLanguage: Schema.optional(Schema.NullOr(TrackLanguage)),
  quality: Schema.optional(QualityPreference),
});
export type TrackPreferencesPatch = Schema.Schema.Type<typeof TrackPreferencesPatch>;
export const TrackKind = Schema.Literals(["audio", "subtitle"]);
export type TrackKind = Schema.Schema.Type<typeof TrackKind>;
export const SavedTrack = Schema.Struct({
  sourceId: Schema.String,
  streamId: Schema.String,
  language: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  codec: Schema.NullOr(Schema.String),
  channels: Schema.NullOr(Schema.Number),
  commentary: Schema.NullOr(Schema.Boolean),
  forced: Schema.NullOr(Schema.Boolean),
  hearingImpaired: Schema.NullOr(Schema.Boolean),
  /** Where the track sits among its file's tracks of the same kind. Older servers leave it out. */
  position: Schema.optional(
    Schema.Struct({
      index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      count: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
});
export type SavedTrack = Schema.Schema.Type<typeof SavedTrack>;
export const SubtitleChoice = Schema.Union([SavedTrack, Schema.Literal("off")]);
export const TrackMemory = Schema.Struct({
  preferences: TrackPreferences,
  audio: Schema.NullOr(SavedTrack),
  subtitle: Schema.NullOr(SubtitleChoice),
  /** Null inherits the viewer's setting. Older servers leave it out. */
  quality: Schema.optional(Schema.NullOr(QualityPreference)),
});
export type TrackMemory = Schema.Schema.Type<typeof TrackMemory>;
/** What a title remembers for a viewer: its tracks and its quality. */
export const RememberedKind = Schema.Literals(["audio", "subtitle", "quality"]);
export type RememberedKind = Schema.Schema.Type<typeof RememberedKind>;
export const TrackChoiceInput = Schema.Struct({
  kind: RememberedKind,
  // null inherits settings; "off" is an explicit subtitle override.
  choice: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
});
export type TrackChoiceInput = Schema.Schema.Type<typeof TrackChoiceInput>;
export const DEFAULT_QUALITY: QualityPreference = "original";
export const DEFAULT_TRACK_PREFERENCES: TrackPreferences = {
  audioLanguage: "en",
  subtitleLanguage: null,
  quality: DEFAULT_QUALITY,
};
export const defaultTrackMemory = (): TrackMemory => ({
  preferences: DEFAULT_TRACK_PREFERENCES,
  audio: null,
  subtitle: null,
});

const languageAliases: Readonly<Record<string, string>> = {
  fre: "fr",
  ger: "de",
  chi: "zh",
  dut: "nl",
  cze: "cs",
  gre: "el",
  per: "fa",
  rum: "ro",
  may: "ms",
  slo: "sk",
  baq: "eu",
  ice: "is",
  alb: "sq",
  arm: "hy",
  bur: "my",
  geo: "ka",
  mac: "mk",
  mao: "mi",
  tib: "bo",
  wel: "cy",
};
export const normalizeTrackLanguage = (value: string | null | undefined): string | null => {
  const code = value?.trim().toLowerCase().replaceAll("_", "-").split("-")[0];
  if (!code || ["und", "unk", "unknown", "zxx"].includes(code)) return null;
  const alias = languageAliases[code] ?? code;
  try {
    return new Intl.Locale(alias).language;
  } catch {
    return null;
  }
};
const normalizedText = (value: string | null | undefined): string | null =>
  value?.trim().toLowerCase().replace(/\s+/g, " ") || null;

const ofKind = (streams: ReadonlyArray<PlayableStream>, kind: PlayableStream["kind"]) =>
  streams.filter((stream) => stream.kind === kind).sort((a, b) => a.ordinal - b.ordinal);

const describeStream = (sourceId: string, stream: PlayableStream) => ({
  sourceId,
  streamId: stream.id,
  language: normalizeTrackLanguage(stream.language),
  title: normalizedText(stream.title),
  codec: normalizedText(stream.codec),
  channels: stream.channels ?? null,
  commentary: stream.commentary ?? null,
  forced: stream.forced ?? null,
  hearingImpaired: stream.hearingImpaired ?? null,
});

/** `streams` are the file's playable streams, which place the track among its siblings. */
export const describeTrack = (
  sourceId: string,
  stream: PlayableStream,
  streams: ReadonlyArray<PlayableStream> = [],
): SavedTrack => {
  const siblings = ofKind(streams, stream.kind);
  const index = siblings.findIndex((sibling) => sibling.id === stream.id);
  return {
    ...describeStream(sourceId, stream),
    ...(index === -1 ? {} : { position: { index, count: siblings.length } }),
  };
};

/**
 * An untagged track matches only by position, in a file whose tracks of that kind are all untagged
 * and as many as where it was chosen, as in a season ripped from one disc set.
 */
const matchUnlabeled = (
  streams: ReadonlyArray<PlayableStream>,
  sourceId: string,
  saved: SavedTrack,
): PlayableStream | undefined => {
  if (saved.position === undefined || streams.length !== saved.position.count) return undefined;
  if (streams.some((stream) => normalizeTrackLanguage(stream.language) !== null)) return undefined;
  const candidate = streams[saved.position.index];
  if (candidate === undefined) return undefined;
  const descriptor = describeStream(sourceId, candidate);
  const fields = ["title", "codec", "channels", "commentary", "forced", "hearingImpaired"] as const;
  return fields.every((field) => saved[field] === descriptor[field]) ? candidate : undefined;
};

const matchOverride = (
  streams: ReadonlyArray<PlayableStream>,
  sourceId: string,
  saved: SavedTrack,
): PlayableStream | undefined => {
  if (saved.sourceId === sourceId) {
    const exact = streams.find((stream) => stream.id === saved.streamId);
    if (exact !== undefined) {
      const descriptor = describeStream(sourceId, exact);
      const fields = [
        "language",
        "title",
        "codec",
        "channels",
        "commentary",
        "forced",
        "hearingImpaired",
      ] as const;
      if (fields.every((field) => saved[field] === null || saved[field] === descriptor[field]))
        return exact;
    }
  }
  // Legacy scans have unknown roles, which never establish identity across files, even when there
  // happens to be just one candidate. A missing language falls back to position alone.
  if (saved.commentary === null || saved.forced === null || saved.hearingImpaired === null)
    return undefined;
  if (saved.language === null) return matchUnlabeled(streams, sourceId, saved);
  const candidates = streams.filter((stream) => {
    const descriptor = describeStream(sourceId, stream);
    return (
      descriptor.language === saved.language &&
      descriptor.title === saved.title &&
      descriptor.commentary === saved.commentary &&
      descriptor.forced === saved.forced &&
      descriptor.hearingImpaired === saved.hearingImpaired
    );
  });
  if (candidates.length === 1) return candidates[0];
  const distinguished = candidates.filter(
    (stream) =>
      (saved.codec === null || normalizedText(stream.codec) === saved.codec) &&
      (saved.channels === null || stream.channels === saved.channels),
  );
  return distinguished.length === 1 ? distinguished[0] : undefined;
};

const byLanguage = (tracks: ReadonlyArray<PlayableStream>, language: string | null) => {
  const normalized = normalizeTrackLanguage(language);
  return normalized === null
    ? undefined
    : tracks.find((track) => normalizeTrackLanguage(track.language) === normalized);
};

export const resolveTrackSelection = (
  streams: ReadonlyArray<PlayableStream>,
  sourceId: string,
  memory: TrackMemory = defaultTrackMemory(),
): { audio: PlayableStream | null; subtitle: PlayableStream | null } => {
  const audio = ofKind(streams, "audio");
  const subtitles = ofKind(streams, "subtitle");
  return {
    audio:
      (memory.audio === null ? undefined : matchOverride(audio, sourceId, memory.audio)) ??
      byLanguage(audio, memory.preferences.audioLanguage) ??
      audio[0] ??
      null,
    subtitle:
      memory.subtitle === "off"
        ? null
        : ((memory.subtitle === null
            ? undefined
            : matchOverride(subtitles, sourceId, memory.subtitle)) ??
          byLanguage(subtitles, memory.preferences.subtitleLanguage) ??
          null),
  };
};

/** The tracks the viewer's settings pick when the title has no choice of its own. */
export const defaultTracks = (
  streams: ReadonlyArray<PlayableStream>,
  preferences: TrackPreferences,
): { audio: string | null; subtitle: string | null } => {
  const selected = resolveTrackSelection(streams, "", { preferences, audio: null, subtitle: null });
  return { audio: selected.audio?.id ?? null, subtitle: selected.subtitle?.id ?? null };
};
