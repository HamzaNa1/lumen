import type { MusicQuery } from "@lumen/contracts";
import {
  albums,
  artists,
  artworkAssignments,
  catalogItemSources,
  catalogItems,
  type DatabaseClient,
  itemWatchStates,
  libraryProfiles,
  libraryRoots,
  mediaSources,
  tracks,
} from "@lumen/database";
import { and, countDistinct, eq, sql } from "drizzle-orm";
import { resumePositionSeconds, sourceAvailable } from "./CatalogColumns";

const cover = sql<string | null>`(
  select ${artworkAssignments.artworkId} from ${artworkAssignments}
  where ${artworkAssignments.albumId} is null and ${artworkAssignments.artistId} is null
    and ${artworkAssignments.trackId} = ${tracks.id} and ${artworkAssignments.isPrimary} = 1
  limit 1
)`;

export const musicRows = (database: DatabaseClient, query: MusicQuery) => {
  const { libraryId, artistId, albumId } = query;
  const filter = and(
    eq(tracks.libraryId, libraryId),
    eq(catalogItems.libraryId, libraryId),
    eq(catalogItems.kind, "track"),
    eq(libraryProfiles.kind, "music"),
    artistId === undefined ? undefined : eq(artists.id, artistId),
    albumId === undefined ? undefined : eq(albums.id, albumId),
    query.itemId === undefined ? undefined : eq(catalogItems.id, query.itemId),
  );
  const byArtist = query.view === "artists";
  const id = byArtist ? artists.id : albums.id;
  const title = byArtist ? artists.name : albums.title;
  return {
    collections: () =>
      database
        .select({
          id,
          title,
          artistId: artists.id,
          artist: artists.name,
          artworkId: sql<string | null>`min(${cover})`,
          count: countDistinct(byArtist ? albums.id : catalogItems.id),
        })
        .from(tracks)
        .innerJoin(libraryProfiles, eq(libraryProfiles.libraryId, tracks.libraryId))
        .innerJoin(catalogItemSources, eq(catalogItemSources.sourceId, tracks.sourceId))
        .innerJoin(catalogItems, eq(catalogItems.id, catalogItemSources.itemId))
        .innerJoin(albums, eq(albums.id, tracks.albumId))
        .innerJoin(artists, eq(artists.id, albums.albumArtistId))
        .where(filter)
        .groupBy(id)
        .orderBy(byArtist ? artists.normalizedName : albums.normalizedTitle, id),
    tracks: (userId: string) =>
      database
        .select({
          id: catalogItems.id,
          libraryId: catalogItems.libraryId,
          title: catalogItems.title,
          kind: catalogItems.kind,
          durationMs: tracks.durationMs,
          year: albums.releaseYear,
          artworkId: cover,
          resumePositionSeconds,
          albumId: albums.id,
          album: albums.title,
          artistId: artists.id,
          artist: artists.name,
          trackNumber: tracks.trackNumber,
          discNumber: tracks.discNumber,
          available: sql<boolean>`max(${sourceAvailable})`.mapWith(Boolean),
        })
        .from(tracks)
        .innerJoin(libraryProfiles, eq(libraryProfiles.libraryId, tracks.libraryId))
        .innerJoin(catalogItemSources, eq(catalogItemSources.sourceId, tracks.sourceId))
        .innerJoin(catalogItems, eq(catalogItems.id, catalogItemSources.itemId))
        .innerJoin(mediaSources, eq(mediaSources.id, tracks.sourceId))
        .innerJoin(libraryRoots, eq(libraryRoots.id, mediaSources.rootId))
        .leftJoin(albums, eq(albums.id, tracks.albumId))
        .leftJoin(artists, eq(artists.id, albums.albumArtistId))
        .leftJoin(
          itemWatchStates,
          and(eq(itemWatchStates.itemId, catalogItems.id), eq(itemWatchStates.userId, userId)),
        )
        .where(filter)
        .groupBy(catalogItems.id)
        .orderBy(
          ...(albumId === undefined
            ? []
            : [
                sql`coalesce(${tracks.discNumber}, 1)`,
                sql`coalesce(${tracks.trackNumber}, nullif(cast(${catalogItems.sortTitle} as integer), 0)) asc nulls last`,
              ]),
          catalogItems.sortTitle,
          catalogItems.id,
        ),
  };
};
