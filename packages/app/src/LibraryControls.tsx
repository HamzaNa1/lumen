import {
  decodeLibraryBrowse,
  defaultBrowse,
  type LibraryBrowse,
  type LibrarySummary,
} from "@lumen/contracts";
import { Button, CheckboxField, SelectField } from "@lumen/ui";
import { ArrowDown, ArrowUp, RotateCcw } from "lucide-react";
import { useState } from "react";
import "./library-controls.css";

const commonSorts = [
  { value: "title", label: "Title" },
  { value: "added", label: "Date added" },
] as const;
const videoSorts = [
  ...commonSorts,
  { value: "year", label: "Release year" },
  { value: "rating", label: "Rating" },
] as const;

const readBrowse = (key: string, music: boolean): LibraryBrowse => {
  try {
    const saved = localStorage.getItem(key);
    if (saved === null) return defaultBrowse;
    const value = decodeLibraryBrowse(JSON.parse(saved));
    if (!music) return value;
    return {
      ...defaultBrowse,
      sort: value.sort === "added" ? "added" : "title",
      direction: value.direction,
      availability: value.availability,
    };
  } catch {
    return defaultBrowse;
  }
};

export const useLibraryBrowse = (key: string, library: LibrarySummary) => {
  const [browse, setBrowse] = useState(() =>
    library.supportsBrowsing ? readBrowse(key, library.kind === "music") : defaultBrowse,
  );
  const change = (next: LibraryBrowse) => {
    setBrowse(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Browsing still works with blocked or full storage.
    }
  };
  const filtered = browse.watch !== "all" || browse.genre !== "" || browse.availability !== "all";
  return {
    browse,
    change,
    filtered,
    clear: () => change({ ...defaultBrowse, sort: browse.sort, direction: browse.direction }),
  };
};

export const LibraryControls = ({
  music,
  genres,
  preferences: { browse, change, filtered },
}: {
  readonly music: boolean;
  readonly genres: readonly string[];
  readonly preferences: ReturnType<typeof useLibraryBrowse>;
}): React.ReactElement => {
  const ascending = browse.direction === "asc";
  const Arrow = ascending ? ArrowUp : ArrowDown;
  const reverse = ascending ? "Sort descending" : "Sort ascending";
  const choices =
    browse.genre && !genres.includes(browse.genre) ? [browse.genre, ...genres] : genres;
  return (
    <fieldset className="library-controls">
      <legend className="sr-only">Sort and filter</legend>
      <div className="library-sort">
        <SelectField
          label="Sort by"
          hideLabel
          value={browse.sort}
          options={music ? commonSorts : videoSorts}
          onValueChange={(sort) =>
            change({ ...browse, sort, direction: sort === "title" ? "asc" : "desc" })
          }
        />
        <Button
          aria-label={reverse}
          title={reverse}
          onClick={() => change({ ...browse, direction: ascending ? "desc" : "asc" })}
        >
          <Arrow size={16} aria-hidden="true" />
        </Button>
      </div>
      {music ? null : (
        <SelectField
          label="Genre"
          hideLabel
          disabled={choices.length === 0}
          value={browse.genre}
          options={[
            { value: "", label: "All genres" },
            ...choices.map((value) => ({ value, label: value })),
          ]}
          onValueChange={(genre) => change({ ...browse, genre })}
        />
      )}
      <SelectField
        label="Availability"
        hideLabel
        value={browse.availability}
        options={[
          { value: "all", label: "Any availability" },
          { value: "available", label: "Available" },
          { value: "unavailable", label: "Unavailable" },
        ]}
        onValueChange={(availability) => change({ ...browse, availability })}
      />
      {music ? null : (
        <CheckboxField
          label="Unwatched"
          checked={browse.watch === "unwatched"}
          onCheckedChange={(checked) => change({ ...browse, watch: checked ? "unwatched" : "all" })}
        />
      )}
      <Button
        variant="ghost"
        disabled={!filtered && browse.sort === "title" && ascending}
        onClick={() => change(defaultBrowse)}
      >
        <RotateCcw size={14} aria-hidden="true" />
        Reset
      </Button>
    </fieldset>
  );
};
