import { Schema } from "effect";

export const LibraryBrowse = Schema.Struct({
  sort: Schema.Literals(["title", "added", "year", "rating"]),
  direction: Schema.Literals(["asc", "desc"]),
  watch: Schema.Literals(["all", "unwatched"]),
  genre: Schema.String,
  availability: Schema.Literals(["all", "available", "unavailable"]),
});
export type LibraryBrowse = Schema.Schema.Type<typeof LibraryBrowse>;

export const defaultBrowse: LibraryBrowse = {
  sort: "title",
  direction: "asc",
  watch: "all",
  genre: "",
  availability: "all",
};

export const decodeLibraryBrowse = Schema.decodeUnknownSync(LibraryBrowse);

export const IpcLibraryItems = Schema.Struct({
  libraryId: Schema.String,
  cursor: Schema.NullOr(Schema.String),
  browse: Schema.optional(LibraryBrowse),
});
