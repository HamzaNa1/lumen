import { Schema } from "effect";
import { CatalogItem, LibrarySummary } from "./models.ts";
import { Uuid } from "./schemas/common";

export const ContinueWatchingVisibility = Schema.Struct({
  itemId: Uuid,
  hidden: Schema.Boolean,
});
export type ContinueWatchingVisibility = Schema.Schema.Type<typeof ContinueWatchingVisibility>;

export const HomeContent = Schema.Struct({
  libraryCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  libraries: Schema.Array(LibrarySummary),
  continueWatching: Schema.Array(CatalogItem),
  continueListening: Schema.Array(CatalogItem),
  nextUp: Schema.Array(
    Schema.Struct({
      ...CatalogItem.fields,
      /** Recently added since the viewer last watched this show. Older servers omit it. */
      isNew: Schema.optional(Schema.Boolean),
    }),
  ),
  latest: Schema.Array(
    Schema.Struct({
      libraryId: Uuid,
      libraryName: Schema.String,
      items: Schema.Array(CatalogItem),
    }),
  ),
});
export type HomeContent = Schema.Schema.Type<typeof HomeContent>;

/** An explicit denial replaces cached Home content, even across desktop IPC. */
export type HomeResult = (HomeContent & { readonly canHideContinueWatching: boolean }) | null;
