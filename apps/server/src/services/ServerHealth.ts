import { ScanRunStats, type ServerHealth } from "@lumen/contracts";
import {
  authSessions,
  type DatabaseClient,
  devices,
  jobs,
  libraries,
  libraryRootStates,
  libraryRoots,
  playbackSessions,
  scanRuns,
  tracks,
  users,
} from "@lumen/database";
import { and, asc, desc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { LIBRARY_WATCHER_JOB } from "../jobs/ServerJobs";
import { sessionExpiresInMs } from "./AuthSessionToken";

const isStats = Schema.is(ScanRunStats);
const folderLimit = 100;
const playbackLimit = 50;
// Clients report every nine seconds. A playback grant can survive an hour of silence.
const recentHeartbeatMs = 60_000;

export const readServerHealth = (
  database: DatabaseClient,
  connectedSessions: readonly string[],
  checkIntervalMs: number,
  asOfMs: number,
): Effect.Effect<ServerHealth, unknown> =>
  database.transaction((tx) =>
    Effect.gen(function* () {
      const watcher = yield* tx
        .select({ state: jobs.state })
        .from(jobs)
        .where(eq(jobs.kind, LIBRARY_WATCHER_JOB))
        .orderBy(desc(jobs.createdAtMs))
        .limit(1)
        .get();
      const folders = yield* tx
        .select({
          library: libraries.name,
          path: libraryRoots.path,
          enabled: sql<boolean>`${libraries.isEnabled} and ${libraryRoots.isEnabled}`.mapWith(
            Boolean,
          ),
          isAvailable: libraryRootStates.isAvailable,
          lastSeenAtMs: libraryRootStates.lastSeenAtMs,
          unavailableReason: libraryRootStates.unavailableReason,
          lastCheckAtMs: libraryRootStates.lastCheckAtMs,
          lastSuccessfulCheckAtMs: libraryRootStates.lastSuccessfulCheckAtMs,
        })
        .from(libraryRoots)
        .leftJoin(libraryRootStates, eq(libraryRoots.id, libraryRootStates.rootId))
        .innerJoin(libraries, eq(libraries.id, libraryRoots.libraryId))
        .orderBy(
          desc(libraries.isEnabled),
          desc(libraryRoots.isEnabled),
          asc(libraryRootStates.isAvailable),
          asc(libraries.name),
          asc(libraryRoots.priority),
          asc(libraryRoots.path),
        )
        .limit(folderLimit + 1);

      const scans = yield* tx
        .select({
          library: libraries.name,
          id: scanRuns.id,
          incompleteFolders: scanRuns.incompleteFolders,
          origin: scanRuns.origin,
          mode: scanRuns.mode,
          status: scanRuns.status,
          createdAtMs: scanRuns.createdAtMs,
          finishedAtMs: scanRuns.finishedAtMs,
          stats: scanRuns.stats,
        })
        .from(scanRuns)
        .innerJoin(libraries, eq(libraries.id, scanRuns.libraryId))
        .where(sql`${scanRuns.mode} != 'refresh' or ${scanRuns.origin} is not null`)
        .orderBy(desc(scanRuns.createdAtMs), desc(scanRuns.id))
        .limit(10);

      const identity = {
        viewer: users.displayName,
        device: devices.name,
        platform: devices.platform,
      };
      const active = and(eq(users.isActive, true), isNull(devices.revokedAtMs));
      const signedIn = and(
        isNull(authSessions.revokedAtMs),
        gt(authSessions.expiresAtMs, asOfMs),
        gt(authSessions.lastUsedAtMs, asOfMs - sessionExpiresInMs),
      );
      const connected =
        connectedSessions.length === 0
          ? []
          : yield* tx
              .select({ ...identity, id: devices.id, lastSeenAtMs: devices.lastSeenAtMs })
              .from(authSessions)
              .innerJoin(devices, eq(devices.id, authSessions.deviceId))
              .innerJoin(users, eq(users.id, devices.userId))
              .where(and(active, signedIn, inArray(authSessions.id, connectedSessions)))
              .groupBy(devices.id)
              .orderBy(desc(devices.lastSeenAtMs));

      const playback = yield* tx
        .select({
          ...identity,
          key: sql<number>`${playbackSessions}.rowid`,
          title: tracks.title,
          state: playbackSessions.state,
          lastSeenAtMs: playbackSessions.lastSeenAtMs,
        })
        .from(playbackSessions)
        .innerJoin(tracks, eq(tracks.id, playbackSessions.activeTrackId))
        .innerJoin(devices, eq(devices.id, playbackSessions.deviceId))
        .innerJoin(users, eq(users.id, devices.userId))
        .where(
          and(
            active,
            isNull(playbackSessions.closedAtMs),
            gt(playbackSessions.expiresAtMs, asOfMs),
            gt(playbackSessions.lastSeenAtMs, asOfMs - recentHeartbeatMs),
            lte(playbackSessions.lastSeenAtMs, asOfMs),
            inArray(playbackSessions.state, ["playing", "paused", "buffering"]),
            sql`exists (select 1 from ${authSessions} where ${authSessions.deviceId} = ${devices.id} and ${signedIn})`,
          ),
        )
        .orderBy(desc(playbackSessions.lastSeenAtMs))
        .limit(playbackLimit + 1);
      return {
        asOfMs,
        checkIntervalMs,
        watcher: watcher?.state ?? null,
        folders: folders.slice(0, folderLimit),
        moreFolders: folders.length > folderLimit,
        // Some earlier servers stored only a subset of the discovery counts.
        scans: scans.map((scan) => ({ ...scan, stats: isStats(scan.stats) ? scan.stats : null })),
        devices: connected,
        playback: playback.slice(0, playbackLimit),
        morePlayback: playback.length > playbackLimit,
      };
    }),
  );
