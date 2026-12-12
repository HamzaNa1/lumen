import { albums, artists, type DatabaseTransaction } from "@lumen/database";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { newUuid } from "../core/Security";

export const normalize = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .trim();

export function musicMetadata(
  raw: Readonly<Record<string, string>>,
  parts: readonly string[],
  fileTitle: string,
) {
  const tags = new Map(
    Object.entries(raw).map(([key, value]) => [key.toLowerCase(), value.trim() || null]),
  );
  const numberTag = (key: string) => {
    const value = Number(tags.get(key)?.split("/")[0]);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  };
  const folders = parts.slice(0, -1);
  const disc = folders.at(-1)?.match(/^(?:cd|disc|disk)\s*(\d{1,4})$/iu);
  if (disc && folders.length >= 3) folders.pop();
  const album = tags.get("album") ?? folders.at(-1);
  return {
    title: tags.get("title") ?? fileTitle,
    artist:
      tags.get("album_artist") ??
      tags.get("artist") ??
      folders.at(-2) ??
      (album ? "Unknown artist" : null),
    album: album ?? "Unknown album",
    trackNumber:
      numberTag("track") ??
      numberTag("tracknumber") ??
      (Number(fileTitle.match(/^(\d{1,4})[ ._-]/u)?.[1]) || null),
    discNumber: numberTag("disc") ?? numberTag("discnumber") ?? (Number(disc?.[1]) || null),
  };
}

export const musicAlbum = Effect.fn("MediaIngest.musicAlbum")(function* (
  transaction: DatabaseTransaction,
  libraryId: string,
  music: ReturnType<typeof musicMetadata>,
) {
  if (!music.artist) return null;
  const normalizedName = normalize(music.artist);
  const normalizedTitle = normalize(music.album);
  if (!normalizedName || !normalizedTitle) return null;
  const found = yield* transaction
    .select({ id: artists.id })
    .from(artists)
    .where(and(eq(artists.libraryId, libraryId), eq(artists.normalizedName, normalizedName)))
    .get();
  const albumArtistId = found?.id ?? newUuid();
  if (!found)
    yield* transaction
      .insert(artists)
      .values({ id: albumArtistId, libraryId, name: music.artist, normalizedName });
  const album = yield* transaction
    .select({ id: albums.id })
    .from(albums)
    .where(
      and(
        eq(albums.libraryId, libraryId),
        eq(albums.albumArtistId, albumArtistId),
        eq(albums.normalizedTitle, normalizedTitle),
      ),
    )
    .get();
  if (album) return album.id;
  const id = newUuid();
  yield* transaction
    .insert(albums)
    .values({ id, libraryId, albumArtistId, title: music.album, normalizedTitle });
  return id;
});
