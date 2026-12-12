import type { LibraryBrowse } from "@lumen/contracts";
import {
  catalogItemMetadata,
  catalogItemSources,
  catalogItems,
  type DatabaseClient,
  itemWatchStates,
  libraryRoots,
  mediaSources,
  tracks,
} from "@lumen/database";
import { and, asc, eq, inArray, isNotNull, isNull, not, sql } from "drizzle-orm";
import { showPlacement, sourceAvailable } from "./CatalogColumns";

const genres = sql`json_each(case when json_valid(${catalogItemMetadata.genresJson})
  then ${catalogItemMetadata.genresJson} else '[]' end) genre`;
const genreName = sql`trim(genre.value) collate nocase`;

export const libraryGenres = (database: DatabaseClient, libraryIds: readonly string[]) =>
  database.all<{ name: string }>(sql`
    select min(trim(genre.value)) as name
    from ${catalogItems}
    join ${catalogItemMetadata} on ${catalogItemMetadata.itemId} = ${catalogItems.id},
      ${genres}
    where ${inArray(catalogItems.libraryId, libraryIds)} and ${catalogItems.parentId} is null
      and genre.type = 'text' and ${genreName} <> ''
    group by ${genreName} order by ${genreName}
  `);

const playable = sql`exists (
  select 1 from ${catalogItemSources}
  join ${mediaSources} on ${mediaSources.id} = ${catalogItemSources.sourceId}
    and ${mediaSources.libraryId} = ${catalogItems.libraryId}
  join ${tracks} on ${tracks.sourceId} = ${mediaSources.id} and ${tracks.libraryId} = ${catalogItems.libraryId}
  join ${libraryRoots} on ${libraryRoots.id} = ${mediaSources.rootId}
  where ${catalogItemSources.itemId} = ${catalogItems.id} and ${sourceAvailable}
)`;

export const libraryFilter = (
  database: DatabaseClient,
  libraryIds: readonly string[],
  userId: string,
  browse: LibraryBrowse,
) => {
  const scope = inArray(catalogItems.libraryId, libraryIds);
  const filters = [scope, isNull(catalogItems.parentId)];
  if (browse.genre !== "") {
    filters.push(sql`exists (select 1 from ${genres}
      where genre.type = 'text' and ${genreName} = trim(${browse.genre}))`);
  }

  // Group episodes once across the library, including those directly under a show.
  const place = showPlacement();
  const episodes = () =>
    database
      .select({ showId: place.showId })
      .from(catalogItems)
      .innerJoin(place.parent, place.onParent)
      .leftJoin(place.show, place.onShow);
  const episodeScope = and(scope, eq(catalogItems.kind, "episode"), isNotNull(place.showId));
  if (browse.watch === "unwatched") {
    const watched = episodes()
      .leftJoin(
        itemWatchStates,
        and(eq(itemWatchStates.itemId, catalogItems.id), eq(itemWatchStates.userId, userId)),
      )
      .where(episodeScope)
      .groupBy(place.showId)
      .having(sql`min(coalesce(${itemWatchStates.completed}, 0)) = 1`);
    filters.push(sql`case when ${catalogItems.kind} = 'show'
      then ${catalogItems.id} not in (${watched})
      else coalesce(${itemWatchStates.completed}, 0) = 0 end`);
  }
  if (browse.availability !== "all") {
    const availableShows = episodes().where(and(episodeScope, playable));
    const available = sql`case when ${catalogItems.kind} = 'show'
      then ${catalogItems.id} in (${availableShows}) else ${playable} end`;
    filters.push(browse.availability === "available" ? available : not(available));
  }
  return and(...filters);
};

export const libraryOrder = ({ sort, direction }: LibraryBrowse) => {
  const column = {
    title: catalogItems.sortTitle,
    year: catalogItems.year,
    added: catalogItems.addedAtMs,
    rating: catalogItemMetadata.communityRating,
  }[sort];
  const primary =
    direction === "asc" ? sql`${column} asc nulls last` : sql`${column} desc nulls last`;
  return sort === "title"
    ? [primary, asc(catalogItems.id)]
    : [primary, asc(catalogItems.sortTitle), asc(catalogItems.id)];
};
