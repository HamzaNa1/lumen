import { extname } from "node:path";
import {
  type DownloadSyncRequest,
  type DownloadSyncResult,
  type DownloadTicket,
  isTextSubtitle,
  isWatchCompleted,
  type MediaChapter,
  mediaRevision,
  type PlayableMedia,
  type PlayableStream,
  type PlaybackProgress,
  type PlaybackSession,
  type PreloadTicket,
  type StartPlaybackBody,
  type SubtitleRequest,
  shouldSaveWatchProgress,
  type TrackChoiceInput,
  type TrackMemory,
  type TrackPreferences,
  type TrackPreferencesPatch,
} from "@lumen/contracts";
import {
  catalogItemSources,
  catalogItems,
  chapters as chapterTable,
  Database,
  devices,
  itemWatchStates,
  libraryRoots,
  mediaSources,
  playbackGrants,
  playbackProgress,
  playbackSessions,
  Repositories,
  serverPlaybackSequences,
  serverPlaybackWatchVersions,
  streams as streamTable,
  tracks,
} from "@lumen/database";
import { and, asc, desc, eq, gt, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { Schema } from "effect";
import { Context, Effect, Layer } from "effect";
import {
  badRequest,
  conflict,
  forbidden,
  mediaUnavailable,
  notFound,
  ServerError,
} from "../core/Errors";
import { canonicalPath, isPathWithin } from "../core/Paths";
import { hashToken, newOpaqueToken, newUuid } from "../core/Security";
import type { HeartbeatBody, ProgressBody } from "../http/Schemas";
import { mediaType } from "../media/MediaType";
import { AccessControl } from "./AccessControl";
import type { AuthPrincipal } from "./AuthService";
import { sourceAvailable } from "./CatalogColumns";
import { type AuthorizedMedia, downloadedTrack, makeDownloadGrants } from "./DownloadGrants";

type HeartbeatInput = Schema.Schema.Type<typeof HeartbeatBody>;
type ProgressInput = Schema.Schema.Type<typeof ProgressBody>;

import { makeTrackMemoryStore } from "./TrackMemoryStore";

const playbackLifetimeMs = 3_600_000;

export type PlaybackStream = PlayableStream;

export interface MediaFile {
  readonly absolutePath: string;
  readonly size: number;
  readonly modifiedAtMs: number;
  readonly mimeType: string;
}

export interface AuthorizedTrack extends MediaFile {
  readonly trackId: string;
  readonly userId: string;
}

export interface PlaybackStartResponse {
  readonly session: PlaybackSession;
  readonly trackMemory: TrackMemory;
  readonly grantToken: string;
  readonly itemId: string;
  /** The show an episode belongs to, or the movie itself. */
  readonly titleId: string | null;
  readonly sourceId: string;
  readonly sourceGeneration: number;
  readonly title: string;
  readonly streamPath: string;
  readonly durationSeconds: number | null;
  readonly streams: ReadonlyArray<PlaybackStream>;
  readonly media: PlayableMedia;
  readonly chapters: ReadonlyArray<MediaChapter>;
  readonly grantExpiresInSeconds: number;
}

export interface PlaybackServiceShape {
  readonly preferences: (principal: AuthPrincipal) => Effect.Effect<TrackPreferences, unknown>;
  readonly updatePreferences: (
    principal: AuthPrincipal,
    input: TrackPreferencesPatch,
  ) => Effect.Effect<TrackPreferences, unknown>;
  readonly saveChoice: (
    principal: AuthPrincipal,
    sessionId: string,
    input: TrackChoiceInput,
    nowMs: number,
  ) => Effect.Effect<TrackMemory, unknown>;
  readonly start: (
    principal: AuthPrincipal,
    input: StartPlaybackBody,
    nowMs: number,
  ) => Effect.Effect<PlaybackStartResponse, unknown>;
  readonly heartbeat: (
    principal: AuthPrincipal,
    sessionId: string,
    input: HeartbeatInput,
    nowMs: number,
  ) => Effect.Effect<PlaybackSession, unknown>;
  readonly stop: (
    principal: AuthPrincipal,
    sessionId: string,
    nowMs: number,
  ) => Effect.Effect<void, unknown>;
  readonly progress: (
    principal: AuthPrincipal,
    sessionId: string,
    input: ProgressInput,
    nowMs: number,
  ) => Effect.Effect<PlaybackProgress, unknown>;
  /** Extends a session's grant to the bytes of the item a viewer will likely play next. */
  readonly preload: (
    principal: AuthPrincipal,
    sessionId: string,
    itemId: string,
    nowMs: number,
  ) => Effect.Effect<PreloadTicket, unknown>;
  /**
   * Authorizes a media request by the viewer's own access to the item rather than by a grant.
   * Unknown and inaccessible media are both not found. Jellyfin compatibility: Jellyfin apps hold
   * no grant, and only the Jellyfin module calls this; remove it with that module.
   */
  readonly authorizeTrack: (
    principal: AuthPrincipal,
    itemOrTrackId: string,
    nowMs: number,
  ) => Effect.Effect<AuthorizedTrack, unknown>;
  readonly authorizeSubtitle: (
    principal: AuthPrincipal,
    input: SubtitleRequest,
  ) => Effect.Effect<AuthorizedMedia & { trackId: string; index: number }, unknown>;
  /** Authorizes a media request made with a playback grant or a download grant. */
  readonly authorizeGrant: (
    grantToken: string,
    trackId: string,
    nowMs: number,
  ) => Effect.Effect<AuthorizedMedia, unknown>;
  readonly issueDownload: (
    principal: AuthPrincipal,
    itemId: string,
    nowMs: number,
  ) => Effect.Effect<DownloadTicket, unknown>;
  readonly syncDownloads: (
    principal: AuthPrincipal,
    held: DownloadSyncRequest["downloads"],
    nowMs: number,
  ) => Effect.Effect<ReadonlyArray<DownloadSyncResult>, unknown>;
  readonly revokeDownload: (
    principal: AuthPrincipal,
    downloadId: string,
    nowMs: number,
  ) => Effect.Effect<void, unknown>;
}

export const makePlaybackService = Effect.gen(function* () {
  const database = yield* Database;
  const repositories = yield* Repositories;
  const access = yield* AccessControl;
  const trackMemory = yield* makeTrackMemoryStore;
  const resolveTrack = Effect.fn("Playback.resolveTrack")(function* (
    requestedId: string,
    activeTrackId: string | null = null,
  ) {
    const row = yield* database
      .select({ id: tracks.id, available: sourceAvailable })
      .from(tracks)
      .innerJoin(mediaSources, eq(mediaSources.id, tracks.sourceId))
      .innerJoin(libraryRoots, eq(libraryRoots.id, mediaSources.rootId))
      .leftJoin(
        catalogItemSources,
        and(
          eq(catalogItemSources.sourceId, tracks.sourceId),
          eq(catalogItemSources.itemId, requestedId),
        ),
      )
      .where(
        or(
          eq(tracks.id, requestedId),
          inArray(
            tracks.sourceId,
            database
              .select({ id: catalogItemSources.sourceId })
              .from(catalogItemSources)
              .where(eq(catalogItemSources.itemId, requestedId)),
          ),
        ),
      )
      // A folder returning mid-session must not move heartbeats or progress to another track.
      .orderBy(
        desc(sql`${tracks.id} = ${activeTrackId}`),
        desc(sourceAvailable),
        desc(catalogItemSources.isPrimary),
        asc(mediaSources.id),
      )
      .limit(1)
      .get();
    if (row == null) return yield* notFound("Media source not found");
    return row;
  });

  const playableTrack = Effect.fn("Playback.playableTrack")(function* (
    principal: AuthPrincipal,
    requestedId: string,
    nowMs: number,
    playback?: StartPlaybackBody,
  ) {
    const track = yield* resolveTrack(requestedId);
    yield* access.requireTrack(principal, track.id, "playback:control", nowMs);
    if (track.available) return track.id;
    if (playback === undefined || playback.download === null) return yield* mediaUnavailable();
    const local = yield* downloadedTrack(database, principal, requestedId, playback.download);
    if (local === null) return yield* mediaUnavailable();
    yield* access.requireTrack(principal, local, "playback:control", nowMs);
    return local;
  });

  /** What a client needs to know about a file to play it, shared by playback and downloads. */
  const describeTrack = Effect.fn("Playback.describeTrack")(function* (
    principal: AuthPrincipal,
    trackId: string,
  ) {
    const source = yield* database
      .select({
        sourceId: tracks.sourceId,
        primaryStreamId: tracks.primaryStreamId,
        title: tracks.title,
        durationMs: tracks.durationMs,
        absolutePath: mediaSources.absolutePath,
        sizeBytes: mediaSources.fileSizeBytes,
        modifiedAtMs: sql<number>`coalesce(${mediaSources.modifiedAtMs}, 0)`,
      })
      .from(tracks)
      .innerJoin(mediaSources, eq(mediaSources.id, tracks.sourceId))
      .where(eq(tracks.id, trackId))
      .get();
    if (source == null) return yield* notFound("Media source not found");
    const streams = (yield* database
      .select({
        id: streamTable.id,
        kind: streamTable.kind,
        ordinal: streamTable.ordinal,
        codec: streamTable.codec,
        language: streamTable.language,
        title: streamTable.title,
        isDefault: streamTable.isDefault,
        channels: streamTable.channels,
        commentary: streamTable.commentary,
        forced: streamTable.forced,
        hearingImpaired: streamTable.hearingImpaired,
        bitrate: streamTable.bitrate,
        sampleRateHz: streamTable.sampleRateHz,
      })
      .from(streamTable)
      .where(
        and(
          eq(streamTable.sourceId, source.sourceId),
          inArray(streamTable.kind, ["audio", "subtitle"]),
          sql`${streamTable.ordinal} is not null`,
        ),
      )
      .orderBy(asc(streamTable.ordinal))) as ReadonlyArray<PlaybackStream>;
    const video = yield* database
      .select({
        codec: streamTable.codec,
        width: streamTable.width,
        height: streamTable.height,
        bitrate: streamTable.bitrate,
      })
      .from(streamTable)
      .where(and(eq(streamTable.sourceId, source.sourceId), eq(streamTable.kind, "video")))
      .orderBy(desc(streamTable.isDefault), asc(streamTable.ordinal))
      .limit(1)
      .get();
    const chapters = yield* database
      .select({
        title: chapterTable.title,
        startSeconds: sql<number>`${chapterTable.startMs} / 1000.0`,
        endSeconds: sql<number>`${chapterTable.endMs} / 1000.0`,
      })
      .from(chapterTable)
      .where(eq(chapterTable.streamId, source.primaryStreamId))
      .orderBy(asc(chapterTable.startMs), asc(chapterTable.ordinal));
    const extension = extname(source.absolutePath).slice(1).toLowerCase();
    const titleId = yield* trackMemory.titleOf(trackId);
    return {
      trackMemory: yield* trackMemory.memory(principal, titleId),
      titleId,
      sourceId: source.sourceId,
      title: source.title,
      durationSeconds: source.durationMs === null ? null : Math.round(source.durationMs / 1000),
      streams,
      chapters,
      media: {
        container: extension === "" ? null : extension,
        mimeType: mediaType(source.absolutePath),
        sizeBytes: source.sizeBytes,
        ...(source.sizeBytes === null
          ? {}
          : { revision: mediaRevision(source.sizeBytes, source.modifiedAtMs) }),
        video:
          video == null
            ? null
            : {
                codec: video.codec,
                size:
                  video.width === null || video.height === null
                    ? null
                    : { width: video.width, height: video.height },
                bitrate: video.bitrate,
              },
      },
    } satisfies Omit<
      PlaybackStartResponse,
      | "session"
      | "grantToken"
      | "itemId"
      | "sourceGeneration"
      | "streamPath"
      | "grantExpiresInSeconds"
    >;
  });

  const downloads = yield* makeDownloadGrants({ access, playableTrack, describe: describeTrack });

  const start: PlaybackServiceShape["start"] = Effect.fn("Playback.start")(
    function* (principal, input, nowMs) {
      const device = yield* database
        .select({ id: devices.id, revokedAtMs: devices.revokedAtMs })
        .from(devices)
        .where(and(eq(devices.id, principal.deviceId), eq(devices.userId, principal.user.id)))
        .get();
      if (device == null || device.revokedAtMs !== null)
        return yield* forbidden("Device is unavailable");
      if (input.trackId === null) return yield* badRequest("A source is required for direct play");
      const trackId = yield* playableTrack(principal, input.trackId, nowMs, input);
      const watchVersion = yield* database
        .select({
          itemId: catalogItems.id,
          manualVersion: sql<number>`coalesce(${itemWatchStates.manualVersion}, 0)`,
        })
        .from(catalogItems)
        .innerJoin(catalogItemSources, eq(catalogItemSources.itemId, catalogItems.id))
        .innerJoin(tracks, eq(tracks.sourceId, catalogItemSources.sourceId))
        .leftJoin(
          itemWatchStates,
          and(
            eq(itemWatchStates.itemId, catalogItems.id),
            eq(itemWatchStates.userId, principal.user.id),
          ),
        )
        .where(eq(tracks.id, trackId))
        .limit(1)
        .get();
      const grantToken = newOpaqueToken();
      const sessionId = newUuid();
      const session = yield* repositories.activity
        .startPlayback({
          sessionId,
          userId: principal.user.id,
          deviceId: principal.deviceId,
          grantTokenHash: hashToken(grantToken),
          activeTrackId: trackId,
          nowMs,
          expiresAtMs: nowMs + playbackLifetimeMs,
        })
        .pipe(
          Effect.mapError((cause) =>
            conflict(cause instanceof Error ? cause.message : "Playback could not start"),
          ),
        );
      if (watchVersion != null) {
        yield* database.insert(serverPlaybackWatchVersions).values({
          sessionId,
          trackId,
          ...watchVersion,
        });
      }
      yield* repositories.activity
        .upsertGrant({
          id: newUuid(),
          sessionId: session.id,
          trackId,
          canSeek: true,
          canSkip: false,
          maxBitrateKbps: null,
          expiresAtMs: nowMs + playbackLifetimeMs,
        })
        .pipe(
          Effect.mapError((cause) =>
            conflict(cause instanceof Error ? cause.message : "Grant could not be created"),
          ),
        );
      const playable = yield* describeTrack(principal, trackId);
      return {
        session,
        grantToken,
        itemId: input.trackId,
        ...playable,
        sourceGeneration: 1,
        streamPath: `/api/v1/media/${encodeURIComponent(trackId)}`,
        grantExpiresInSeconds: playbackLifetimeMs / 1000,
      };
    },
  );

  const heartbeat: PlaybackServiceShape["heartbeat"] = Effect.fn("Playback.heartbeat")(
    function* (principal, sessionId, input, nowMs) {
      const session = (yield* database
        .select()
        .from(playbackSessions)
        .where(eq(playbackSessions.id, sessionId))
        .get()) as (PlaybackSession & { userId: string }) | undefined;
      if (session == null) return yield* notFound("Playback session not found");
      if (session.userId !== principal.user.id)
        return yield* forbidden("Playback session belongs to another user");
      if (session.closedAtMs !== null || session.expiresAtMs <= nowMs)
        return yield* conflict("Playback session is closed");
      const activeTrackId =
        input.activeTrackId === null
          ? null
          : (yield* resolveTrack(input.activeTrackId, session.activeTrackId)).id;
      const current = yield* database
        .select({ id: playbackGrants.id, trackId: playbackGrants.trackId })
        .from(playbackGrants)
        .where(and(eq(playbackGrants.sessionId, sessionId), gt(playbackGrants.expiresAtMs, nowMs)));
      const playing = new Set([activeTrackId, session.activeTrackId]);
      const trackIds = new Set(current.map((grant) => grant.trackId));
      if (activeTrackId !== null) trackIds.add(activeTrackId);
      // A preload grant exists only beside something that plays. When the session goes idle it
      // goes too, or it would count as the session's own item and could convert.
      const goingIdle = activeTrackId === null && session.activeTrackId !== null;
      const lost = new Set<string>();
      for (const trackId of trackIds) {
        if (goingIdle && !playing.has(trackId)) {
          lost.add(trackId);
          continue;
        }
        const check = access.requireTrack(principal, trackId, "playback:control", nowMs);
        // A preloaded item the viewer can no longer reach loses its grant; what plays keeps going.
        if (playing.has(trackId)) yield* check;
        else if (
          !(yield* check.pipe(Effect.match({ onFailure: () => false, onSuccess: () => true })))
        )
          lost.add(trackId);
      }
      if (lost.size > 0)
        yield* database
          .delete(playbackGrants)
          .where(
            and(
              eq(playbackGrants.sessionId, sessionId),
              inArray(playbackGrants.trackId, [...lost]),
            ),
          );
      const grants = current.filter((grant) => !lost.has(grant.trackId));
      return yield* database.transaction((transaction) =>
        Effect.gen(function* () {
          const [updated] = yield* transaction
            .update(playbackSessions)
            .set({
              state: input.state,
              activeTrackId,
              lastSeenAtMs: nowMs,
              expiresAtMs: sql`max(${playbackSessions.expiresAtMs}, ${nowMs + playbackLifetimeMs})`,
              errorCode: input.errorCode ?? null,
            })
            .where(
              and(
                eq(playbackSessions.id, sessionId),
                eq(playbackSessions.userId, principal.user.id),
                isNull(playbackSessions.closedAtMs),
                gt(playbackSessions.expiresAtMs, nowMs),
              ),
            )
            .returning();
          if (updated == null) return yield* conflict("Playback session is closed");
          yield* transaction
            .update(playbackGrants)
            .set({ expiresAtMs: updated.expiresAtMs })
            .where(
              and(
                eq(playbackGrants.sessionId, sessionId),
                inArray(
                  playbackGrants.id,
                  grants.map((grant) => grant.id),
                ),
                gt(playbackGrants.expiresAtMs, nowMs),
              ),
            );
          return { ...updated, state: input.state };
        }),
      );
    },
  );

  const stop: PlaybackServiceShape["stop"] = Effect.fn("Playback.stop")(
    function* (principal, sessionId, nowMs) {
      yield* database
        .update(playbackSessions)
        .set({
          state: "ended",
          closedAtMs: nowMs,
          lastSeenAtMs: nowMs,
        })
        .where(
          and(
            eq(playbackSessions.id, sessionId),
            eq(playbackSessions.userId, principal.user.id),
            isNull(playbackSessions.closedAtMs),
            gt(playbackSessions.expiresAtMs, nowMs),
          ),
        );
    },
  );

  const progress: PlaybackServiceShape["progress"] = Effect.fn("Playback.progress")(
    function* (principal, sessionId, input, nowMs) {
      if (input.durationMs !== null && input.positionMs > input.durationMs)
        return yield* badRequest("Position exceeds duration");
      const session = yield* database
        .select({
          userId: playbackSessions.userId,
          activeTrackId: playbackSessions.activeTrackId,
          expiresAtMs: playbackSessions.expiresAtMs,
          closedAtMs: playbackSessions.closedAtMs,
        })
        .from(playbackSessions)
        .where(eq(playbackSessions.id, sessionId))
        .get();
      if (session == null) return yield* notFound("Playback session not found");
      if (session.userId !== principal.user.id)
        return yield* forbidden("Playback session belongs to another user");
      if (session.closedAtMs !== null || session.expiresAtMs <= nowMs)
        return yield* conflict("Playback session is closed");
      const { id: trackId } = yield* resolveTrack(input.trackId, session.activeTrackId);
      yield* access.requireTrack(principal, trackId, "playback:control", nowMs);
      const result = yield* database.transaction((transaction) =>
        Effect.gen(function* () {
          const sequence = yield* transaction
            .select({ sequence: serverPlaybackSequences.sequence })
            .from(serverPlaybackSequences)
            .where(
              and(
                eq(serverPlaybackSequences.sessionId, sessionId),
                eq(serverPlaybackSequences.trackId, trackId),
              ),
            )
            .get();
          if (sequence != null && input.sequence <= sequence.sequence) {
            const existing = yield* transaction
              .select()
              .from(playbackProgress)
              .where(
                and(
                  eq(playbackProgress.sessionId, sessionId),
                  eq(playbackProgress.trackId, trackId),
                ),
              )
              .get();
            if (existing != null) return existing;
          }
          yield* transaction
            .insert(serverPlaybackSequences)
            .values({
              sessionId,
              trackId,
              sequence: input.sequence,
            })
            .onConflictDoUpdate({
              target: [serverPlaybackSequences.sessionId, serverPlaybackSequences.trackId],
              set: { sequence: input.sequence },
            });
          const [updated] = yield* transaction
            .insert(playbackProgress)
            .values({
              sessionId,
              trackId,
              positionMs: input.positionMs,
              durationMs: input.durationMs,
              updatedAtMs: nowMs,
            })
            .onConflictDoUpdate({
              target: [playbackProgress.sessionId, playbackProgress.trackId],
              set: {
                positionMs: input.positionMs,
                durationMs: input.durationMs,
                updatedAtMs: nowMs,
              },
            })
            .returning();
          if (updated === undefined)
            return yield* Effect.die(new Error("Progress upsert returned no row"));
          const completed = isWatchCompleted(input.positionMs, input.durationMs);
          if (!shouldSaveWatchProgress(input.positionMs, completed)) return updated;
          const watchVersion = yield* transaction
            .select()
            .from(serverPlaybackWatchVersions)
            .where(
              and(
                eq(serverPlaybackWatchVersions.sessionId, sessionId),
                eq(serverPlaybackWatchVersions.trackId, trackId),
              ),
            )
            .get();
          if (watchVersion != null) {
            const positionSeconds = Math.round(input.positionMs / 1000);
            yield* transaction
              .insert(itemWatchStates)
              .values({
                userId: principal.user.id,
                itemId: watchVersion.itemId,
                positionSeconds,
                completed,
                ownershipGeneration: 1,
                manualVersion: watchVersion.manualVersion,
                updatedAtMs: nowMs,
              })
              .onConflictDoUpdate({
                target: [itemWatchStates.userId, itemWatchStates.itemId],
                set: {
                  positionSeconds,
                  completed,
                  hiddenFromContinueWatching: false,
                  updatedAtMs: nowMs,
                },
                setWhere: eq(itemWatchStates.manualVersion, watchVersion.manualVersion),
              });
          }
          return updated;
        }),
      );
      return result;
    },
  );

  const preload: PlaybackServiceShape["preload"] = Effect.fn("Playback.preload")(
    function* (principal, sessionId, itemId, nowMs) {
      const session = yield* database
        .select({
          userId: playbackSessions.userId,
          activeTrackId: playbackSessions.activeTrackId,
          closedAtMs: playbackSessions.closedAtMs,
          expiresAtMs: playbackSessions.expiresAtMs,
        })
        .from(playbackSessions)
        .where(eq(playbackSessions.id, sessionId))
        .get();
      if (session == null) return yield* notFound("Playback session not found");
      if (session.userId !== principal.user.id)
        return yield* forbidden("Playback session belongs to another user");
      if (session.closedAtMs !== null || session.expiresAtMs <= nowMs)
        return yield* conflict("Playback session is closed");
      if (session.activeTrackId === null)
        return yield* conflict("Nothing is playing in this session");
      const trackId = yield* playableTrack(principal, itemId, nowMs);
      const playable = yield* describeTrack(principal, trackId);
      // One preload at a time: the grant for an earlier one goes.
      yield* database
        .delete(playbackGrants)
        .where(
          and(
            eq(playbackGrants.sessionId, sessionId),
            notInArray(playbackGrants.trackId, [session.activeTrackId, trackId]),
          ),
        );
      yield* repositories.activity.upsertGrant({
        id: newUuid(),
        sessionId,
        trackId,
        canSeek: true,
        canSkip: false,
        maxBitrateKbps: null,
        expiresAtMs: session.expiresAtMs,
      });
      return {
        itemId,
        sourceId: playable.sourceId,
        streamPath: `/api/v1/media/${encodeURIComponent(trackId)}`,
        durationSeconds: playable.durationSeconds,
        media: playable.media,
      };
    },
  );

  /** The file a catalog row names, while it is still a regular path inside its root. */
  const resolveFile = Effect.fn("Playback.resolveFile")(function* (
    row: {
      readonly absolutePath: string;
      readonly rootPath: string;
      readonly size: number;
      readonly modifiedAtMs: number;
    },
    missing: string,
  ) {
    const [root, file] = yield* Effect.all([
      Effect.promise(() => canonicalPath(row.rootPath)),
      Effect.promise(() => canonicalPath(row.absolutePath)),
    ]);
    if (!isPathWithin(root, file)) return yield* notFound(missing);
    return {
      absolutePath: file,
      size: row.size,
      modifiedAtMs: row.modifiedAtMs,
      mimeType: mediaType(file) ?? "application/octet-stream",
    } satisfies MediaFile;
  });

  // Jellyfin compatibility; see `authorizeTrack` in PlaybackServiceShape.
  const authorizeTrack: PlaybackServiceShape["authorizeTrack"] = Effect.fn(
    "Playback.authorizeTrack",
  )(function* (principal, itemOrTrackId, nowMs) {
    const missing = "Media source not found";
    const { id: trackId } = yield* resolveTrack(itemOrTrackId);
    yield* access
      .requireTrack(principal, trackId, "playback:control", nowMs)
      .pipe(
        Effect.catch((cause) =>
          cause instanceof ServerError && cause.code === "forbidden"
            ? notFound(missing)
            : Effect.fail(cause),
        ),
      );
    const row = yield* database
      .select({
        absolutePath: mediaSources.absolutePath,
        rootPath: libraryRoots.path,
        size: mediaSources.fileSizeBytes,
        modifiedAtMs: sql<number>`coalesce(${mediaSources.modifiedAtMs}, 0)`,
      })
      .from(tracks)
      .innerJoin(mediaSources, eq(mediaSources.id, tracks.sourceId))
      .innerJoin(libraryRoots, eq(libraryRoots.id, mediaSources.rootId))
      .where(and(eq(tracks.id, trackId), sourceAvailable))
      .get();
    if (row == null || row.size == null) return yield* notFound(missing);
    const file = yield* resolveFile({ ...row, size: row.size }, missing);
    return { ...file, trackId, userId: principal.user.id };
  });

  const authorizeGrant: PlaybackServiceShape["authorizeGrant"] = Effect.fn(
    "Playback.authorizeGrant",
  )(function* (grantToken, trackId, nowMs) {
    const row = yield* database
      .select({
        sessionId: playbackSessions.id,
        userId: playbackSessions.userId,
        activeTrackId: playbackSessions.activeTrackId,
        absolutePath: mediaSources.absolutePath,
        rootPath: libraryRoots.path,
        size: mediaSources.fileSizeBytes,
        modifiedAtMs: sql<number>`coalesce(${mediaSources.modifiedAtMs}, 0)`,
      })
      .from(playbackGrants)
      .innerJoin(playbackSessions, eq(playbackSessions.id, playbackGrants.sessionId))
      .innerJoin(tracks, eq(tracks.id, playbackGrants.trackId))
      .innerJoin(mediaSources, eq(mediaSources.id, tracks.sourceId))
      .innerJoin(libraryRoots, eq(libraryRoots.id, mediaSources.rootId))
      .where(
        and(
          sourceAvailable,
          eq(playbackSessions.grantTokenHash, hashToken(grantToken)),
          eq(playbackGrants.trackId, trackId),
          isNull(playbackSessions.closedAtMs),
          gt(playbackSessions.expiresAtMs, nowMs),
          gt(playbackGrants.expiresAtMs, nowMs),
        ),
      )
      .get();
    if (row == null || row.size == null)
      return yield* downloads.authorize(grantToken, trackId, nowMs);
    const file = yield* resolveFile(
      { ...row, size: row.size },
      "Playback grant is invalid or expired",
    );
    return {
      ...file,
      sessionId: row.sessionId,
      userId: row.userId,
      preloaded: row.activeTrackId !== null && row.activeTrackId !== trackId,
    };
  });

  const authorizeSubtitle: PlaybackServiceShape["authorizeSubtitle"] = Effect.fn(
    "Playback.authorizeSubtitle",
  )(function* (principal, { grant, trackId, streamId, revision }) {
    const now = Date.now();
    const media = yield* authorizeGrant(grant, trackId, now);
    const missing = "Subtitle not found";
    if (
      media.userId !== principal.user.id ||
      mediaRevision(media.size, media.modifiedAtMs) !== revision
    )
      return yield* notFound(missing);
    yield* access.requireTrack(principal, trackId, "playback:control", now);
    const stream = yield* database
      .select({ index: streamTable.ordinal, codec: streamTable.codec })
      .from(playbackSessions)
      .innerJoin(tracks, eq(tracks.id, playbackSessions.activeTrackId))
      .innerJoin(streamTable, eq(streamTable.sourceId, tracks.sourceId))
      .where(
        and(
          eq(playbackSessions.id, media.sessionId),
          eq(playbackSessions.deviceId, principal.deviceId),
          eq(tracks.id, trackId),
          eq(streamTable.id, streamId),
          eq(streamTable.kind, "subtitle"),
        ),
      )
      .get();
    if (stream?.index == null || !isTextSubtitle(stream.codec)) return yield* notFound(missing);
    return { ...media, trackId, index: stream.index };
  });

  return {
    start,
    heartbeat,
    stop,
    progress,
    preload,
    authorizeTrack,
    authorizeGrant,
    authorizeSubtitle,
    issueDownload: downloads.issue,
    syncDownloads: downloads.sync,
    revokeDownload: downloads.revoke,
    preferences: trackMemory.preferences,
    updatePreferences: trackMemory.updatePreferences,
    saveChoice: trackMemory.saveChoice,
  };
});

export class PlaybackService extends Context.Service<PlaybackService, PlaybackServiceShape>()(
  "@lumen/server/Playback",
) {}
export const PlaybackServiceLive = Layer.effect(PlaybackService, makePlaybackService);
