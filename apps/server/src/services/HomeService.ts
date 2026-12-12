import type {
  CatalogItem,
  ContinueWatchingVisibility,
  HomeContent,
  LibrarySummary,
} from "@lumen/contracts";
import {
  catalogItems,
  Database,
  itemWatchStates,
  libraries,
  libraryProfiles,
} from "@lumen/database";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { badRequest, notFound } from "../core/Errors";
import { AccessControl } from "./AccessControl";
import type { AuthPrincipal } from "./AuthService";
import { placeEpisodes } from "./EpisodePlacement";
import { homeCardColumns, homeItems, latestEpisodesQuery, nextUpQuery } from "./HomeQueries";

export interface HomeServiceShape {
  readonly setVisibility: (
    principal: AuthPrincipal,
    input: ContinueWatchingVisibility,
    nowMs: number,
  ) => Effect.Effect<void, unknown>;
  readonly content: (
    principal: AuthPrincipal,
    nowMs: number,
  ) => Effect.Effect<HomeContent, unknown>;
}

export const makeHomeService = Effect.gen(function* () {
  const db = yield* Database;
  const access = yield* AccessControl;
  const setVisibility: HomeServiceShape["setVisibility"] = Effect.fn("Home.setVisibility")(
    function* (principal, { itemId, hidden }, nowMs) {
      const item = yield* db
        .select({ libraryId: catalogItems.libraryId, kind: catalogItems.kind })
        .from(catalogItems)
        .where(eq(catalogItems.id, itemId))
        .get();
      if (item == null) return yield* notFound("Item not found");
      yield* access.requireLibrary(principal, item.libraryId, "library:read", nowMs);
      if (item.kind !== "movie" && item.kind !== "episode")
        return yield* badRequest("Only movies and episodes appear in Continue watching");
      yield* db
        .update(itemWatchStates)
        .set({ hiddenFromContinueWatching: hidden })
        .where(
          and(
            eq(itemWatchStates.userId, principal.user.id),
            eq(itemWatchStates.itemId, itemId),
            eq(itemWatchStates.completed, false),
            gt(itemWatchStates.positionSeconds, 0),
          ),
        );
    },
  );
  const content: HomeServiceShape["content"] = Effect.fn("Home.content")(
    function* (principal, nowMs) {
      const libraryIds = yield* access.accessibleLibraryIds(principal, nowMs);
      const result: HomeContent = {
        libraryCount: libraryIds.length,
        libraries: [],
        continueWatching: [],
        continueListening: [],
        nextUp: [],
        latest: [],
      };
      if (libraryIds.length === 0) return result;
      const accessibleLibraries = yield* db
        .select({
          id: libraries.id,
          name: libraries.name,
          slug: libraries.slug,
          kind: sql<LibrarySummary["kind"]>`coalesce(${libraryProfiles.kind}, 'movies')`,
          isEnabled: libraries.isEnabled,
          createdAtMs: libraries.createdAtMs,
          updatedAtMs: libraries.updatedAtMs,
        })
        .from(libraries)
        .leftJoin(libraryProfiles, eq(libraryProfiles.libraryId, libraries.id))
        .where(inArray(libraries.id, libraryIds))
        .orderBy(asc(libraries.name), asc(libraries.id));
      const latest: HomeContent["latest"][number][] = [];
      const place = <A extends CatalogItem>(items: ReadonlyArray<A>) =>
        placeEpisodes(db, principal.user.id, items);
      const resume = (audio: boolean) =>
        db.all<CatalogItem>(sql`
      WITH items AS (${homeItems(principal.user.id, libraryIds)})
      SELECT ${homeCardColumns} FROM items
      WHERE available = 1 AND completed = 0 AND resumePositionSeconds > 0
        AND ${audio ? sql`kind = 'track'` : sql`kind IN ('movie', 'episode') AND hidden = 0`}
      ORDER BY activity DESC, id DESC LIMIT 12
    `);
      const continueWatching = yield* place(yield* resume(false));
      const continueListening = yield* resume(true);
      const candidates = yield* db.all<CatalogItem & { newAtMs: number | null }>(
        nextUpQuery(principal.user.id, libraryIds, nowMs - 30 * 86400000),
      );
      const nextUp = yield* place(
        candidates.map(({ newAtMs, ...item }) => ({ ...item, isNew: newAtMs !== null })),
      );
      for (const library of accessibleLibraries) {
        const items = yield* db.all<CatalogItem>(
          library.kind === "shows"
            ? latestEpisodesQuery(principal.user.id, library.id)
            : sql`
        WITH items AS (${homeItems(principal.user.id, [library.id])})
        SELECT ${homeCardColumns} FROM items
        WHERE available = 1 AND kind IN ('movie', 'track') AND (kind = 'track' OR completed = 0)
        ORDER BY addedAtMs DESC, id DESC LIMIT ${library.kind === "music" ? 30 : 16}
      `,
        );
        if (items.length > 0)
          latest.push({
            libraryId: library.id,
            libraryName: library.name,
            items: yield* place(items),
          });
      }
      return {
        ...result,
        libraries: accessibleLibraries,
        latest,
        continueWatching,
        continueListening,
        nextUp,
      };
    },
  );
  return { content, setVisibility };
});

export class HomeService extends Context.Service<HomeService, HomeServiceShape>()(
  "@lumen/server/HomeService",
) {}
export const HomeServiceLive = Layer.effect(HomeService, makeHomeService);
