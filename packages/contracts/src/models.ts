import { Schema } from "effect";
import { PlayerQuality } from "./adaptive.ts";
import { ServerRoute } from "./routes.ts";
import { Sha256Digest, UserRole, UtcMillis, Uuid } from "./schemas/common.ts";
import { ServerInfo } from "./server.ts";
import { TrackMemory, TrackPreferences } from "./track-memory.ts";
import { WatchSyncInfo } from "./watch-groups.ts";

// Application models shared by every client. They describe what the apps render, independent of
// how a platform transports them (HTTP for the browser, IPC for the desktop renderer).

export const AccountSummary = Schema.Struct({
  connectionId: Schema.String.check(Schema.isMinLength(1)),
  serverId: Schema.String.check(Schema.isMinLength(1)),
  /** The name the server gives itself. */
  serverName: Schema.String.check(Schema.isMinLength(1)),
  origin: Schema.String.check(Schema.isMinLength(1)),
  /** Known routes to this server, ordered by priority (LAN first). */
  routes: Schema.optional(Schema.Array(ServerRoute)),
  /** Saved plain HTTP routes this connection's token was not issued for; signing in over one enables it. */
  routesNeedingSignIn: Schema.optional(Schema.Array(ServerRoute)),
  username: Schema.String.check(Schema.isMinLength(1)),
  userId: Schema.String.check(Schema.isMinLength(1)),
  role: UserRole,
  secureStorageAvailable: Schema.Boolean,
  lastConnectedAtMs: Schema.NullOr(UtcMillis),
});
export type AccountSummary = Schema.Schema.Type<typeof AccountSummary>;

export const AccountList = Schema.Struct({
  accounts: Schema.Array(AccountSummary),
  activeConnectionId: Schema.NullOr(Schema.String),
});
export type AccountList = Schema.Schema.Type<typeof AccountList>;

export const ServerDiscovery = Schema.Struct({
  origin: Schema.String.check(Schema.isMinLength(1)),
  identity: ServerInfo,
  setupRequired: Schema.Boolean,
});
export type ServerDiscovery = Schema.Schema.Type<typeof ServerDiscovery>;

export const ConnectionInput = Schema.Struct({
  origin: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  username: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  displayName: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  password: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
});
export type ConnectionInput = Schema.Schema.Type<typeof ConnectionInput>;

export const LibrarySummary = Schema.Struct({
  id: Uuid,
  name: Schema.String.check(Schema.isMinLength(1)),
  slug: Schema.String.check(Schema.isMinLength(1)),
  kind: Schema.Literals(["movies", "shows", "music"]),
  isEnabled: Schema.Boolean,
  supportsBrowsing: Schema.optional(Schema.Boolean),
  createdAtMs: UtcMillis,
  updatedAtMs: UtcMillis,
});
export type LibrarySummary = Schema.Schema.Type<typeof LibrarySummary>;

/** The hash of an image's bytes. Servers from before artwork had revisions leave it out. */
const ArtworkRevision = Schema.optional(Schema.NullOr(Sha256Digest));

/** One image, and where known the revision that names its exact bytes. */
export const ArtworkRef = Schema.Struct({ id: Uuid, revision: Schema.NullOr(Sha256Digest) });
export type ArtworkRef = Schema.Schema.Type<typeof ArtworkRef>;

/**
 * The widths, in pixels, a server scales revisioned artwork to. A width between two steps is
 * served at the next one up, so clients that ask for the steps themselves share cached images.
 */
export const ARTWORK_WIDTHS = [320, 640, 960, 1920] as const;

/** The step that covers an image drawn this many device pixels wide. */
export const artworkWidth = (pixels: number): number =>
  ARTWORK_WIDTHS.find((width) => width >= pixels) ?? Math.max(...ARTWORK_WIDTHS);

const artworkRef = (id: string | null, revision: string | null | undefined): ArtworkRef | null =>
  id === null ? null : { id, revision: revision ?? null };

/** An item's poster, or the still an episode has in its place. */
export const posterOf = (item: {
  readonly artworkId: string | null;
  readonly artworkRevision?: string | null | undefined;
}): ArtworkRef | null => artworkRef(item.artworkId, item.artworkRevision);

export const backdropOf = (item: {
  readonly backdropId: string | null;
  readonly backdropRevision?: string | null | undefined;
}): ArtworkRef | null => artworkRef(item.backdropId, item.backdropRevision);

/** A catalog item, without the place in its show that an episode can carry. */
export const CatalogItemBase = Schema.Struct({
  id: Uuid,
  libraryId: Uuid,
  title: Schema.String.check(Schema.isMinLength(1)),
  kind: Schema.String.check(Schema.isMinLength(1)),
  durationMs: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  year: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  artworkId: Schema.NullOr(Uuid),
  artworkRevision: ArtworkRevision,
  completed: Schema.optional(Schema.Boolean),
  resumePositionSeconds: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  parentId: Schema.optional(Schema.NullOr(Uuid)),
  seriesTitle: Schema.optional(Schema.NullOr(Schema.String)),
  seasonNumber: Schema.optional(Schema.NullOr(Schema.Int)),
  indexNumber: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
  /** The last episode a file holding several consecutive episodes covers. */
  indexNumberEnd: Schema.optional(
    Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
});
export type CatalogItemBase = Schema.Schema.Type<typeof CatalogItemBase>;

/** The show an episode belongs to. */
export const ShowSummary = Schema.Struct({
  id: Uuid,
  title: Schema.String,
});
export type ShowSummary = Schema.Schema.Type<typeof ShowSummary>;

/**
 * Where an episode sits in its show: everything the player says about it beyond the episode
 * itself, sent with the episode so that starting it needs no lookup.
 */
export const EpisodePlacement = Schema.Struct({
  show: ShowSummary,
  /** Null for an episode filed directly under its show. */
  seasonNumber: Schema.NullOr(Schema.Number),
  /** The year the episode's season came out, or its show's where the season's is not known. */
  seasonYear: Schema.NullOr(Schema.Number),
  previous: Schema.NullOr(CatalogItemBase),
  next: Schema.NullOr(CatalogItemBase),
});
export type EpisodePlacement = Schema.Schema.Type<typeof EpisodePlacement>;

export const CatalogItem = Schema.Struct({
  ...CatalogItemBase.fields,
  communityRating: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Sent with an episode of a show; left out for anything else and by older servers. */
  placement: Schema.optional(EpisodePlacement),
});
export type CatalogItem = Schema.Schema.Type<typeof CatalogItem>;

/** The episodes before and after one in its show. */
export const AdjacentEpisodes = Schema.Struct({
  previous: Schema.NullOr(CatalogItem),
  next: Schema.NullOr(CatalogItem),
});
export type AdjacentEpisodes = Schema.Schema.Type<typeof AdjacentEpisodes>;

export const CatalogItemDetails = Schema.Struct({
  item: Schema.Struct({
    id: Uuid,
    libraryId: Uuid,
    parentId: Schema.NullOr(Uuid),
    indexNumber: Schema.NullOr(Schema.Number),
    /** The last episode a file holding several consecutive episodes covers. */
    indexNumberEnd: Schema.optional(Schema.NullOr(Schema.Number)),
    seriesTitle: Schema.optional(Schema.NullOr(Schema.String)),
    seasonNumber: Schema.optional(Schema.NullOr(Schema.Number)),
    /** The year an episode's season came out, or its show's where the season's is not known. */
    seasonYear: Schema.optional(Schema.NullOr(Schema.Number)),
    title: Schema.String,
    kind: Schema.String,
    year: Schema.NullOr(Schema.Number),
    completed: Schema.optional(Schema.Boolean),
    durationSeconds: Schema.NullOr(Schema.Number),
    artworkId: Schema.NullOr(Uuid),
    artworkRevision: ArtworkRevision,
    overview: Schema.NullOr(Schema.String),
    releaseDate: Schema.NullOr(Schema.String),
    contentRating: Schema.NullOr(Schema.String),
    communityRating: Schema.NullOr(Schema.Number),
    genresJson: Schema.String,
    studiosJson: Schema.String,
    tagsJson: Schema.String,
    externalIdsJson: Schema.String,
    backdropId: Schema.NullOr(Uuid),
    backdropRevision: ArtworkRevision,
    /** Sent with an episode of a show; left out for anything else and by older servers. */
    placement: Schema.optional(EpisodePlacement),
  }),
  sources: Schema.Array(Schema.Struct({ available: Schema.optional(Schema.Boolean) })),
  watchState: Schema.NullOr(
    Schema.Struct({
      positionSeconds: Schema.Number,
      completed: Schema.Boolean,
      hiddenFromContinueWatching: Schema.optional(Schema.Boolean),
    }),
  ),
  isFavorite: Schema.Boolean,
  metadataProviderConfigured: Schema.Boolean,
});
export type CatalogItemDetails = Schema.Schema.Type<typeof CatalogItemDetails>;

/** The catalog item a details response describes, as lists and the player take it. */
export const catalogItemOf = ({ item, watchState }: CatalogItemDetails): CatalogItem => ({
  id: item.id,
  libraryId: item.libraryId,
  parentId: item.parentId,
  title: item.title,
  kind: item.kind,
  year: item.year,
  indexNumber: item.indexNumber,
  indexNumberEnd: item.indexNumberEnd ?? null,
  artworkId: item.artworkId,
  artworkRevision: item.artworkRevision,
  durationMs: item.durationSeconds === null ? null : item.durationSeconds * 1_000,
  completed: item.completed ?? watchState?.completed ?? false,
  resumePositionSeconds:
    watchState === null || watchState.completed ? null : watchState.positionSeconds,
  ...(item.placement === undefined ? {} : { placement: item.placement }),
});

export const CatalogItemPage = Schema.Struct({
  genres: Schema.optional(Schema.Array(Schema.String)),
  items: Schema.Array(CatalogItem),
  nextCursor: Schema.NullOr(Schema.String),
});
export type CatalogItemPage = Schema.Schema.Type<typeof CatalogItemPage>;

export const PlayableStream = Schema.Struct({
  id: Uuid,
  kind: Schema.Literals(["audio", "subtitle"]),
  ordinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  codec: Schema.NullOr(Schema.String),
  language: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  isDefault: Schema.Boolean,
  channels: Schema.optional(Schema.NullOr(Schema.Number)),
  commentary: Schema.optional(Schema.NullOr(Schema.Boolean)),
  forced: Schema.optional(Schema.NullOr(Schema.Boolean)),
  hearingImpaired: Schema.optional(Schema.NullOr(Schema.Boolean)),
  bitrate: Schema.optional(Schema.NullOr(Schema.Number)),
  sampleRateHz: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type PlayableStream = Schema.Schema.Type<typeof PlayableStream>;

/** A named stretch of the file, as its container marks it. */
export const MediaChapter = Schema.Struct({
  title: Schema.String,
  startSeconds: Schema.Number,
  endSeconds: Schema.Number,
});
export type MediaChapter = Schema.Schema.Type<typeof MediaChapter>;

export const Dimensions = Schema.Struct({ width: Schema.Number, height: Schema.Number });
export type Dimensions = Schema.Schema.Type<typeof Dimensions>;

/** The file being played, as the server last scanned it. */
export const PlayableMedia = Schema.Struct({
  /** The file's format, such as "mkv". */
  container: Schema.NullOr(Schema.String),
  mimeType: Schema.optional(Schema.NullOr(Schema.String)),
  sizeBytes: Schema.NullOr(Schema.Number),
  /** Names the file's exact bytes; older servers leave it out. See `mediaRevision`. */
  revision: Schema.optional(Schema.String),
  video: Schema.NullOr(
    Schema.Struct({
      codec: Schema.NullOr(Schema.String),
      size: Schema.NullOr(Dimensions),
      bitrate: Schema.NullOr(Schema.Number),
    }),
  ),
});
export type PlayableMedia = Schema.Schema.Type<typeof PlayableMedia>;

export const PlayerSession = Schema.Struct({
  sessionId: Uuid,
  itemId: Uuid,
  /** The show an episode belongs to, or the movie itself. Older servers leave it out. */
  titleId: Schema.optional(Schema.NullOr(Uuid)),
  sourceId: Uuid,
  title: Schema.String.check(Schema.isMinLength(1)),
  streamUrl: Schema.String.check(Schema.isMinLength(1)),
  durationSeconds: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  streams: Schema.Array(PlayableStream),
  grantExpiresInSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  grantToken: Schema.String.check(Schema.isMinLength(1)),
  trackMemory: Schema.optional(TrackMemory),
  /** Older servers leave it out. */
  media: Schema.optional(PlayableMedia),
  /** Whether the server can convert video into adaptive qualities now; older servers leave it out. */
  adaptive: Schema.optional(Schema.Boolean),
  /** Ordered by start. Older servers leave it out. */
  chapters: Schema.optional(Schema.Array(MediaChapter)),
});
export type PlayerSession = Schema.Schema.Type<typeof PlayerSession>;

/**
 * An item a playback session's grant now also covers, so a client can fetch the start of what
 * it will likely play next. The grant ends with the session; one preload replaces the last.
 */
export const PreloadTicket = Schema.Struct({
  itemId: Uuid,
  sourceId: Uuid,
  streamPath: Schema.String.check(Schema.isMinLength(1)),
  durationSeconds: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  media: PlayableMedia,
});
export type PreloadTicket = Schema.Schema.Type<typeof PreloadTicket>;

export const AudioOutput = Schema.Literals(["stereo", "auto-safe"]);
export type AudioOutput = Schema.Schema.Type<typeof AudioOutput>;

/** How loud a viewer left the player, which a client keeps for whatever it plays next. */
export const VolumeSettings = Schema.Struct({
  volume: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  muted: Schema.Boolean,
});
export type VolumeSettings = Schema.Schema.Type<typeof VolumeSettings>;

export const BufferedRange = Schema.Struct({
  startSeconds: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  endSeconds: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type BufferedRange = Schema.Schema.Type<typeof BufferedRange>;

export const PlayerState = Schema.Struct({
  sessionId: Uuid,
  itemId: Uuid,
  paused: Schema.Boolean,
  positionSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  durationSeconds: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  bufferedRanges: Schema.Array(BufferedRange),
  /** What of the file is kept on this device, in time; approximate for variable bitrates. */
  downloadedRanges: Schema.optional(Schema.Array(BufferedRange)),
  ...VolumeSettings.fields,
  ended: Schema.Boolean,
  streams: Schema.Array(PlayableStream),
  selectedAudioStreamId: Schema.NullOr(Uuid),
  selectedSubtitleStreamId: Schema.NullOr(Uuid),
  subtitlesUnavailable: Schema.optional(Schema.Boolean),
  loadingSubtitleStreamId: Schema.optional(Schema.NullOr(Uuid)),
  trackWarning: Schema.optional(Schema.NullOr(Schema.String)),
  audioOutput: AudioOutput,
  trackMemoryError: Schema.optional(Schema.NullOr(Schema.String)),
  /** The viewer's audio and subtitle settings, which pick the tracks marked as default. */
  trackPreferences: Schema.optional(TrackPreferences),
  /** Playback stalled waiting for data. */
  buffering: Schema.optional(Schema.Boolean),
  /** The platform refuses to start playback until the viewer interacts with the player. */
  awaitingInteraction: Schema.optional(Schema.Boolean),
  /** Left out where the viewer has no quality to choose. */
  quality: Schema.optional(PlayerQuality),
  /** Ordered by start; left out where none are known. */
  chapters: Schema.optional(Schema.Array(MediaChapter)),
});
export type PlayerState = Schema.Schema.Type<typeof PlayerState>;

/** Toward the frame after (1) or before (-1) the one a paused player shows. */
export const FrameStep = Schema.Literals([-1, 1]);
export type FrameStep = Schema.Schema.Type<typeof FrameStep>;

/** What the player is given to play. */
export const PlaybackDelivery = Schema.Union([
  /** The file as it is stored, from the server or, `fromDevice`, from this device's download. */
  Schema.Struct({ kind: Schema.Literal("original"), fromDevice: Schema.Boolean }),
  /** One stream the server converts as it plays; "copy" passes a track through unchanged. */
  Schema.Struct({
    kind: Schema.Literal("converted"),
    video: Schema.Literals(["copy", "h264", "vp8", "none"]),
    audio: Schema.Literals(["copy", "aac", "opus"]),
  }),
  /** Converted pieces of one quality, such as "720p", which the player may change between. */
  Schema.Struct({ kind: Schema.Literal("adaptive"), rendition: Schema.String }),
]);
export type PlaybackDelivery = Schema.Schema.Type<typeof PlaybackDelivery>;

/** Delivery names the source of the bytes. This describes what happens to each stream. */
export const PlaybackProcessing = Schema.Struct({
  method: Schema.Literals([
    "direct",
    "local-remux",
    "local-encode",
    "server-conversion",
    "server-adaptive",
  ]),
  video: Schema.Literals(["original", "copy", "h264", "none"]),
  audio: Schema.Literals(["original", "copy", "aac", "flac", "none"]),
});
export type PlaybackProcessing = Schema.Schema.Type<typeof PlaybackProcessing>;

const VideoFormat = Schema.Struct({
  pixelFormat: Schema.NullOr(Schema.String),
  colourPrimaries: Schema.NullOr(Schema.String),
  colourTransfer: Schema.NullOr(Schema.String),
});
export type VideoFormat = Schema.Schema.Type<typeof VideoFormat>;

/** What a player reports about the playback in progress, for the viewer to troubleshoot it. */
export const PlaybackInfo = Schema.Struct({
  sessionId: Uuid,
  /** What draws the video. */
  player: Schema.String,
  delivery: PlaybackDelivery,
  processing: Schema.optional(PlaybackProcessing),
  inputVideo: Schema.optional(Schema.NullOr(VideoFormat)),
  /** Only present during a local video encode. Each null stage runs in software. */
  localAcceleration: Schema.optional(
    Schema.Struct({
      decoder: Schema.NullOr(Schema.String),
      encoder: Schema.NullOr(Schema.String),
    }),
  ),
  /** How the media reaches the player, such as "HLS over https"; null when it is on this device. */
  protocol: Schema.NullOr(Schema.String),
  quality: Schema.NullOr(PlayerQuality),
  playerSize: Schema.NullOr(Dimensions),
  videoSize: Schema.NullOr(Dimensions),
  droppedFrames: Schema.NullOr(Schema.Number),
  corruptedFrames: Schema.NullOr(Schema.Number),
  /** A platform decoder may itself fall back to software. */
  decoding: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ hardware: Schema.NullOr(Schema.String) }),
      Schema.Struct({ name: Schema.String, platform: Schema.NullOr(Schema.Boolean) }),
    ]),
  ),
  /** The size RTX Video Super Resolution upscales the video to; null when it does not. */
  superResolution: Schema.NullOr(Dimensions),
  /** Chromium allows the driver to upscale to this size but cannot confirm that it did. */
  superResolutionTarget: Schema.optional(Schema.NullOr(Dimensions)),
  /** The video stream supplied to the player's decoder. */
  ...VideoFormat.fields,
  /** The source rate when declared, otherwise estimated from frame timestamps. */
  frameRate: Schema.NullOr(Schema.Number),
  frameRateEstimated: Schema.optional(Schema.Boolean),
  /** Frames per second the player is putting out, as it measures them. */
  outputFrameRate: Schema.NullOr(Schema.Number),
  displayRefreshRate: Schema.NullOr(Schema.Number),
  /** How far audio leads video, in seconds. */
  avSyncSeconds: Schema.NullOr(Schema.Number),
  /** Media clock less the frame timestamp at its expected presentation time. */
  estimatedAvSyncSeconds: Schema.optional(Schema.NullOr(Schema.Number)),
  durationSeconds: Schema.NullOr(Schema.Number),
  /** Null where the server does not describe the file. */
  media: Schema.NullOr(PlayableMedia),
  audio: Schema.NullOr(PlayableStream),
  subtitle: Schema.NullOr(PlayableStream),
  /** The file has subtitles this player cannot show as it plays now, such as while converting. */
  subtitlesUnavailable: Schema.Boolean,
  /** Null outside a watch group. */
  sync: Schema.NullOr(WatchSyncInfo),
});
export type PlaybackInfo = Schema.Schema.Type<typeof PlaybackInfo>;

/** Everything the player says about what is playing, which it shows all at once. */
export const PlayingDescription = Schema.Struct({
  title: Schema.String,
  context: Schema.String,
  /** The still or poster of what is playing, shown until it has a frame of its own. */
  artwork: Schema.NullOr(ArtworkRef),
  hasPreviousEpisode: Schema.Boolean,
  /** The episode after the one playing, where there is one. */
  nextEpisode: Schema.NullOr(
    Schema.Struct({
      title: Schema.String,
      /** Its place in the show, such as "S01E03"; empty where that is not known. */
      context: Schema.String,
      artwork: Schema.NullOr(ArtworkRef),
    }),
  ),
});
export type PlayingDescription = Schema.Schema.Type<typeof PlayingDescription>;

export const PlayerDisplay = Schema.Struct({
  /** What is playing, once known. */
  itemId: Schema.NullOr(Uuid),
  /** Null while any of it is still being looked up, so the controls never show part of it. */
  description: Schema.NullOr(PlayingDescription),
  /**
   * The show the episode playing belongs to. Never known before the description, but it can
   * follow it where an older server makes the show a lookup of its own.
   */
  show: Schema.NullOr(ShowSummary),
  duration: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  loading: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
export type PlayerDisplay = Schema.Schema.Type<typeof PlayerDisplay>;

/** What the viewer asked of the player controls that the application has to carry out. */
export const PlayerAction = Schema.Union([
  Schema.Literals(["back", "retry", "stop", "previous-episode", "next-episode"]),
  Schema.Struct({ play: CatalogItem }),
]);
export type PlayerAction = Schema.Schema.Type<typeof PlayerAction>;
