import { Schema } from "effect";
import { CatalogItemBase } from "./models.ts";
import { Uuid } from "./schemas/common.ts";

export const MusicQuery = Schema.Struct({
  libraryId: Uuid,
  view: Schema.Literals(["artists", "albums", "tracks"]),
  artistId: Schema.optional(Uuid),
  albumId: Schema.optional(Uuid),
  itemId: Schema.optional(Uuid),
  cursor: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
});
export type MusicQuery = Schema.Schema.Type<typeof MusicQuery>;

export const MusicCollection = Schema.Struct({
  id: Uuid,
  title: Schema.String,
  artistId: Schema.NullOr(Uuid),
  artist: Schema.NullOr(Schema.String),
  artworkId: Schema.NullOr(Uuid),
  count: Schema.Int,
});
export type MusicCollection = Schema.Schema.Type<typeof MusicCollection>;

export const MusicTrack = Schema.Struct({
  ...CatalogItemBase.fields,
  artistId: Schema.NullOr(Uuid),
  artist: Schema.NullOr(Schema.String),
  albumId: Schema.NullOr(Uuid),
  album: Schema.NullOr(Schema.String),
  discNumber: Schema.NullOr(Schema.Int),
  trackNumber: Schema.NullOr(Schema.Int),
  available: Schema.Boolean,
});
export type MusicTrack = Schema.Schema.Type<typeof MusicTrack>;

export const MusicPage = Schema.Struct({
  collections: Schema.Array(MusicCollection),
  tracks: Schema.Array(MusicTrack),
  nextCursor: Schema.NullOr(Schema.String),
});
export type MusicPage = Schema.Schema.Type<typeof MusicPage>;

export const MusicStart = Schema.Struct({
  connectionId: Schema.String,
  itemId: Uuid,
  startAtSeconds: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type MusicStart = Schema.Schema.Type<typeof MusicStart>;
