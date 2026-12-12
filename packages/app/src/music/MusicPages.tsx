import type {
  CatalogItem,
  LibrarySummary,
  MusicCollection,
  MusicQuery,
  MusicTrack,
} from "@lumen/contracts";
import { Button, EmptyState, SegmentedControl, StatusState } from "@lumen/ui";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { AudioLines, ChevronLeft, Disc3, ListPlus, Play, Shuffle } from "lucide-react";
import { type ReactNode, useEffect, useSyncExternalStore } from "react";
import { DownloadAllButton, DownloadBadge, useAccountDownloads } from "../Downloads";
import { formatClock, plural } from "../format";
import { useRuntime } from "../Runtime";
import { itemPage, PageHeader, PosterGridSkeleton, useWorkspace } from "../Workspace";
import { Cover } from "./Cover";
import "./music.css";

const sections = [
  { value: "albums", label: "Albums" },
  { value: "artists", label: "Artists" },
  { value: "tracks", label: "Tracks" },
] as const;

export function MusicLibrary({
  library,
  fallback,
}: {
  library: LibrarySummary;
  fallback: ReactNode;
}) {
  const view = useSearch({ from: "/library/$libraryId", select: (s) => s.music ?? "albums" });
  const navigate = useNavigate({ from: "/library/$libraryId" });
  return (
    <MusicBrowser
      query={{ libraryId: library.id, view }}
      fallback={fallback}
      header={
        <PageHeader
          title={library.name}
          actions={
            <SegmentedControl
              label="Browse music"
              value={view}
              options={sections}
              onValueChange={(music) => void navigate({ search: { music } })}
            />
          }
        />
      }
    />
  );
}

export function TrackDetails({ item, actions }: { item: CatalogItem; actions: ReactNode }) {
  const { catalog } = useRuntime();
  const { scope, grouped, music } = useWorkspace();
  const { libraryId } = item;
  const query = { libraryId, view: "tracks", itemId: item.id } as const;
  const result = useQuery({
    queryKey: [...scope, "music", query],
    queryFn: () => catalog.music(query),
  });
  const track = result.data?.tracks[0];
  return (
    <div className="page music-page">
      <Link
        className="music-back"
        to="/library/$libraryId"
        params={{ libraryId }}
        search={{ music: "tracks" }}
      >
        <ChevronLeft size={15} /> Tracks
      </Link>
      <div className="music-hero">
        <Cover title={track?.album ?? item.title} artworkId={track?.artworkId ?? item.artworkId} />
        <div>
          <span className="music-label">Track</span>
          <h1>{item.title}</h1>
          <div className="music-meta">
            {track?.artistId ? (
              <Link
                to="/library/$libraryId/artist/$artistId"
                params={{ libraryId, artistId: track.artistId }}
              >
                {track.artist}
              </Link>
            ) : null}
            {track?.albumId ? (
              <Link
                to="/library/$libraryId/album/$albumId"
                params={{ libraryId, albumId: track.albumId }}
              >
                {track.album}
              </Link>
            ) : null}
            {item.durationMs !== null ? <span>{formatClock(item.durationMs / 1000)}</span> : null}
          </div>
          <div className="music-actions">
            {actions}
            {!grouped && track?.available ? (
              <Button size="lg" onClick={() => music.add([track])}>
                <ListPlus size={17} /> Add to queue
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

export function ArtistPage() {
  const { libraryId, artistId } = useParams({ from: "/library/$libraryId/artist/$artistId" });
  return <MusicBrowser query={{ libraryId, view: "albums", artistId }} />;
}

export function AlbumPage() {
  const { libraryId, albumId } = useParams({ from: "/library/$libraryId/album/$albumId" });
  return <MusicBrowser query={{ libraryId, view: "tracks", albumId }} />;
}

function MusicBrowser({
  query,
  header,
  fallback,
}: {
  query: MusicQuery;
  header?: ReactNode;
  fallback?: ReactNode;
}) {
  const { catalog } = useRuntime();
  const { scope } = useWorkspace();
  const { libraryId, albumId, artistId, view } = query;
  const result = useInfiniteQuery({
    queryKey: [...scope, "music", query],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => catalog.music({ ...query, cursor: pageParam }),
    getNextPageParam: (page) => page?.nextCursor,
  });
  const { fetchNextPage, hasNextPage, isFetching, isError } = result;
  useEffect(() => {
    if (albumId && hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [albumId, fetchNextPage, hasNextPage, isFetching, isError]);
  const pages = result.data?.pages ?? [];
  if (pages[0] === null && fallback) return fallback;
  const collections = pages.flatMap((page) => page?.collections ?? []);
  const tracks = pages.flatMap((page) => page?.tracks ?? []);
  const artist = collections[0]?.artist;
  const empty = !tracks.length && !collections.length;
  return (
    <div className="page music-page">
      {header ?? (
        <Link className="music-back" to="/library/$libraryId" params={{ libraryId }}>
          <ChevronLeft size={15} /> Music library
        </Link>
      )}
      {result.isLoading ? (
        <PosterGridSkeleton count={4} />
      ) : isError ? (
        <StatusState
          title="Couldn’t load music"
          message="Check your connection and library access."
          action={<Button onClick={() => void result.refetch()}>Try again</Button>}
        />
      ) : empty ? (
        <EmptyState
          icon={Disc3}
          title={albumId || artistId ? "This selection is unavailable" : `No ${view} here`}
          message={
            albumId || artistId
              ? "This music may have moved or been removed."
              : view === "tracks"
                ? "Music will appear here after a scan."
                : "Browse Tracks for songs without an artist or album."
          }
          action={
            header && view !== "tracks" ? (
              <Link
                className="music-link"
                to="/library/$libraryId"
                params={{ libraryId }}
                search={{ music: "tracks" }}
              >
                Browse tracks
              </Link>
            ) : undefined
          }
        />
      ) : (
        <>
          {artistId && artist ? (
            <div className="music-hero">
              <Cover artist title={artist} artworkId={null} />
              <div>
                <span className="music-label">Artist</span>
                <h1>{artist}</h1>
                <span>
                  {hasNextPage
                    ? `${collections.length}+ albums`
                    : plural(collections.length, "album")}
                </span>
              </div>
            </div>
          ) : null}
          {collections.length > 0 ? (
            <div className="music-grid">
              {collections.map((collection) => (
                <Collection
                  key={collection.id}
                  collection={collection}
                  artist={view === "artists"}
                  libraryId={libraryId}
                />
              ))}
            </div>
          ) : null}
          {tracks.length > 0 ? (
            <TrackList tracks={tracks} album={!!albumId} complete={!hasNextPage} />
          ) : null}
          {tracks.some((track) => !track.available) ? (
            <Button disabled={isFetching} onClick={() => void result.refetch()}>
              Check availability again
            </Button>
          ) : null}
          {hasNextPage && !albumId ? (
            <div className="load-more">
              <Button variant="ghost" disabled={isFetching} onClick={() => void fetchNextPage()}>
                Load more
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function Collection({
  collection,
  libraryId,
  artist,
}: {
  collection: MusicCollection;
  libraryId: string;
  artist: boolean;
}) {
  const { id, title, artistId, artworkId, count } = collection;
  const target = artist
    ? ({ to: "/library/$libraryId/artist/$artistId", params: { libraryId, artistId: id } } as const)
    : ({ to: "/library/$libraryId/album/$albumId", params: { libraryId, albumId: id } } as const);
  return (
    <article className="music-collection">
      <Link {...target}>
        <Cover artist={artist} title={title} artworkId={artworkId} />
        <strong>{title}</strong>
      </Link>
      {artist || !artistId ? (
        plural(count, "album")
      ) : (
        <Link to="/library/$libraryId/artist/$artistId" params={{ libraryId, artistId }}>
          {collection.artist}
        </Link>
      )}
    </article>
  );
}

function TrackList({
  tracks: catalogTracks,
  album,
  complete,
}: {
  tracks: MusicTrack[];
  album: boolean;
  complete: boolean;
}) {
  const { music, grouped, playItem } = useWorkspace();
  const current = useSyncExternalStore(music.subscribe, music.current);
  const downloads = useAccountDownloads();
  const local = new Set(
    downloads?.filter((entry) => entry.status === "completed").map((entry) => entry.itemId),
  );
  const tracks = catalogTracks.map((track) =>
    !track.available && local.has(track.id) ? { ...track, available: true } : track,
  );
  const first = tracks[0];
  if (!first) return null;
  const { libraryId, artistId, artist } = first;
  const playable = tracks.filter((track) => track.available);
  const duration = tracks.reduce((ms, t) => ms + (t.durationMs ?? 0), 0);
  const multiDisc = album && tracks.some((track) => (track.discNumber ?? 1) > 1);
  const play = (track: MusicTrack) =>
    grouped ? playItem(track) : music.play(album ? playable : [track], track);
  return (
    <>
      {album ? (
        <div className="music-hero">
          <Cover
            title={first.album ?? first.title}
            artworkId={tracks.find((t) => t.artworkId)?.artworkId ?? null}
          />
          <div>
            <span className="music-label">Album</span>
            <h1>{first.album}</h1>
            <div className="music-meta">
              {artistId ? (
                <Link to="/library/$libraryId/artist/$artistId" params={{ libraryId, artistId }}>
                  {artist}
                </Link>
              ) : null}
              <span>
                {plural(tracks.length, "track")}
                {duration > 0 ? ` · ${formatClock(duration / 1000)}` : null}
              </span>
            </div>
            <div className="music-actions">
              <Button
                variant="primary"
                size="lg"
                disabled={!complete || !playable.length}
                onClick={() => {
                  if (grouped && playable[0]) playItem(playable[0]);
                  else music.play(playable);
                }}
              >
                <Play size={16} fill="currentColor" />
                {grouped ? "Play first track" : "Play album"}
              </Button>
              {!grouped ? (
                <>
                  <Button
                    size="lg"
                    disabled={!complete || !playable.length}
                    onClick={() => music.play(playable, undefined, true)}
                  >
                    <Shuffle size={16} />
                    Shuffle
                  </Button>
                  <Button
                    size="lg"
                    disabled={!complete || !playable.length}
                    onClick={() => music.add(playable)}
                  >
                    <ListPlus size={17} />
                    Add to queue
                  </Button>
                </>
              ) : null}
              {complete ? <DownloadAllButton items={playable} label="Download album" /> : null}
            </div>
          </div>
        </div>
      ) : null}
      <div className="music-tracks">
        {tracks.map((track, index) => {
          const active = track.id === current;
          const disc = track.discNumber ?? 1;
          return (
            <div key={track.id}>
              {multiDisc && (index === 0 || (tracks[index - 1]?.discNumber ?? 1) !== disc) ? (
                <h2 className="music-label">Disc {disc}</h2>
              ) : null}
              <div className="music-track" aria-current={active}>
                <button
                  type="button"
                  className="track-play"
                  disabled={!track.available || (album && !complete)}
                  onClick={() => play(track)}
                  aria-label={`Play ${track.title}`}
                >
                  <span className="track-number">
                    {active ? (
                      <AudioLines size={17} />
                    ) : album ? (
                      (track.trackNumber ?? index + 1)
                    ) : (
                      <Play size={14} />
                    )}
                  </span>
                  <Play className="track-hover" size={14} fill="currentColor" />
                  {!album ? (
                    <Cover title={track.album ?? track.title} artworkId={track.artworkId} />
                  ) : null}
                  <span className="track-title">
                    <strong>{track.title}</strong>
                    {!album && track.artist ? <small>{track.artist}</small> : null}
                  </span>
                </button>
                {!album && track.albumId ? (
                  <Link
                    className="track-album"
                    to="/library/$libraryId/album/$albumId"
                    params={{ libraryId, albumId: track.albumId }}
                  >
                    {track.album}
                  </Link>
                ) : null}
                <Link
                  className="track-info"
                  {...itemPage(track)}
                  aria-label={`Details for ${track.title}`}
                >
                  Details
                </Link>
                <DownloadBadge itemId={track.id} />
                <span className="track-time">
                  {!track.available
                    ? "Unavailable"
                    : track.durationMs == null
                      ? "—"
                      : formatClock(track.durationMs / 1000)}
                </span>
                {!grouped ? (
                  <Button
                    variant="icon"
                    aria-label={`Add ${track.title} to queue`}
                    title="Add to queue"
                    disabled={!track.available}
                    onClick={() => music.add([track])}
                  >
                    <ListPlus size={17} />
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
