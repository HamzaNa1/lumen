import { type ArtworkRef, type CatalogItem, type LibrarySummary, posterOf } from "@lumen/contracts";
import { Button, EmptyState, Form, PosterFallback, StatusState } from "@lumen/ui";
import {
  type InfiniteData,
  keepPreviousData,
  type UseInfiniteQueryResult,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, Navigate, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  ChevronLeft,
  ChevronRight,
  LibraryBig,
  LoaderCircle,
  Search as SearchIcon,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useContinueWatchingVisibility, VisibilityNotice } from "./ContinueWatching";
import { episodeCode, formatRuntime, kindLabel, libraryCount, plural, resumeLabel } from "./format";
import { LibraryControls, useLibraryBrowse } from "./LibraryControls";
import { useRuntime } from "./Runtime";
import {
  ARTWORK_SIZE,
  CatalogCard,
  PageHeader,
  PosterGridSkeleton,
  useArtwork,
  useLibraries,
  useWorkspace,
} from "./Workspace";

const yearOf = (item: CatalogItem): string | null =>
  item.year === null ? null : String(item.year);

const NoLibraries = (): React.ReactElement => {
  const { account } = useWorkspace();
  const navigate = useNavigate();
  return (
    <EmptyState
      icon={LibraryBig}
      title="No libraries yet"
      message={
        account.role === "admin"
          ? "Create a library and point it at a folder of movies or shows on the server."
          : "Ask the server administrator to share a library with you."
      }
      action={
        account.role === "admin" ? (
          <Button variant="primary" onClick={() => void navigate({ to: "/admin" })}>
            Set up a library
          </Button>
        ) : undefined
      }
    />
  );
};

const Shelf = ({
  title,
  action,
  children,
}: {
  readonly title: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}): React.ReactElement => {
  const rowRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });
  const updateEdges = useCallback((): void => {
    const row = rowRef.current;
    if (row === null) return;
    const start = row.scrollLeft <= 1;
    const end = row.scrollLeft + row.clientWidth >= row.scrollWidth - 1;
    setEdges((previous) =>
      previous.start === start && previous.end === end ? previous : { start, end },
    );
  }, []);
  useLayoutEffect(() => {
    updateEdges();
  });
  useEffect(() => {
    const row = rowRef.current;
    if (row === null) return;
    const observer = new ResizeObserver(updateEdges);
    observer.observe(row);
    return () => observer.disconnect();
  }, [updateEdges]);
  const scroll = (direction: -1 | 1): void => {
    const row = rowRef.current;
    row?.scrollBy({ left: direction * row.clientWidth * 0.85, behavior: "smooth" });
  };
  return (
    <section className="shelf">
      <header className="shelf-header">
        <h2>{title}</h2>
        <div className="shelf-actions">
          {action}
          {edges.start && edges.end ? null : (
            <>
              <Button
                variant="icon"
                size="sm"
                aria-label={`Scroll ${title} back`}
                disabled={edges.start}
                onClick={() => scroll(-1)}
              >
                <ChevronLeft aria-hidden="true" size={16} />
              </Button>
              <Button
                variant="icon"
                size="sm"
                aria-label={`Scroll ${title} forward`}
                disabled={edges.end}
                onClick={() => scroll(1)}
              >
                <ChevronRight aria-hidden="true" size={16} />
              </Button>
            </>
          )}
        </div>
      </header>
      <div className="shelf-row" ref={rowRef} onScroll={updateEdges}>
        {children}
      </div>
    </section>
  );
};

const remainingTime = (item: CatalogItem) => {
  const position = item.resumePositionSeconds ?? 0;
  const seconds = (item.durationMs ?? 0) / 1000 - position;
  if (seconds <= 0) return resumeLabel(position);
  return seconds < 60 ? "Under 1m left" : `${formatRuntime(seconds)} left`;
};

const HomeCard = ({
  item,
  resume = false,
  hide,
  disabled,
}: {
  readonly item: CatalogItem;
  readonly resume?: boolean;
  readonly hide?: (() => void) | undefined;
  readonly disabled?: boolean;
}) => {
  const episode = item.kind === "episode";
  const context = episode
    ? [episodeCode(item.seasonNumber, item), item.seriesTitle ?? item.placement?.show.title]
        .filter(Boolean)
        .join(" · ")
    : item.seriesTitle;
  const remaining = resume ? remainingTime(item) : null;
  const label = `Hide ${item.title} from Continue watching`;
  return (
    <CatalogCard
      item={item}
      landscape={episode}
      subtitle={context || remaining || yearOf(item)}
      detail={context ? remaining : null}
      extraAction={
        hide ? (
          <Button
            className="watch-button"
            variant="icon"
            size="sm"
            title={label}
            aria-label={label}
            disabled={disabled}
            onClick={hide}
          >
            <X aria-hidden="true" size={16} />
          </Button>
        ) : null
      }
    />
  );
};

const ContinueWatching = ({
  items,
  canHide,
}: {
  readonly items: readonly CatalogItem[];
  readonly canHide: boolean;
}) => {
  const update = useContinueWatchingVisibility();
  const pending = update.isPending && update.variables.hidden ? update.variables.itemId : null;
  const visible = items.filter((item) => item.id !== pending);
  return (
    <>
      {visible.length > 0 ? (
        <Shelf title="Continue watching">
          {visible.map((item) => (
            <HomeCard
              key={item.id}
              item={item}
              resume
              disabled={update.isPending}
              hide={canHide ? () => update.mutate({ itemId: item.id, hidden: true }) : undefined}
            />
          ))}
        </Shelf>
      ) : null}
      <VisibilityNotice update={update} />
    </>
  );
};

const firstPoster = (items: ReadonlyArray<CatalogItem> | undefined): ArtworkRef | null => {
  const item = items?.find((candidate) => candidate.artworkId !== null);
  return item === undefined ? null : posterOf(item);
};

const LibraryTile = ({
  library,
  artwork: knownArtwork,
}: {
  readonly library: LibrarySummary;
  readonly artwork: ArtworkRef | null;
}): React.ReactElement => {
  const runtime = useRuntime();
  const { scope } = useWorkspace();
  const items = useQuery({
    queryKey: [...scope, "items", library.id, "thumbnail"],
    queryFn: () => runtime.catalog.items(library.id),
    enabled: knownArtwork === null,
  });
  const imageUrl = useArtwork(knownArtwork ?? firstPoster(items.data?.items), ARTWORK_SIZE.card);
  const [failedImage, setFailedImage] = useState<string | null>(null);
  return (
    <article className="media-card">
      <Link
        className="media-card-open library-tile"
        to="/library/$libraryId"
        params={{ libraryId: library.id }}
      >
        <span className="media-card-art">
          {imageUrl !== null && failedImage !== imageUrl ? (
            <img
              className="poster"
              src={imageUrl}
              alt=""
              loading="lazy"
              draggable={false}
              onError={() => setFailedImage(imageUrl)}
            />
          ) : (
            <PosterFallback
              title={library.name}
              kind={
                library.kind === "shows" ? "show" : library.kind === "music" ? "album" : "movie"
              }
            />
          )}
        </span>
        <span className="media-card-title">{library.name}</span>
      </Link>
    </article>
  );
};

export const HomePage = (): React.ReactElement => {
  const runtime = useRuntime();
  const { scope } = useWorkspace();
  const home = useQuery({
    queryKey: [...scope, "home"],
    queryFn: () => runtime.catalog.home(),
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: 30_000,
  });
  const data = home.data;
  const retry = () => void home.refetch();
  return (
    <div className="page">
      <PageHeader
        title="Home"
        actions={
          data && home.isRefetchError ? (
            <p role="status">
              Couldn’t refresh Home.{" "}
              <button
                type="button"
                className="text-button"
                disabled={home.isFetching}
                onClick={retry}
              >
                {home.isFetching ? "Retrying…" : "Try again"}
              </button>
            </p>
          ) : undefined
        }
      />
      {home.isLoading ? (
        <section className="shelf">
          <PosterGridSkeleton layout="row" count={8} />
        </section>
      ) : data == null ? (
        <StatusState
          title="Couldn’t load Home"
          message={
            data === null
              ? "Check that you’re signed in and still have access."
              : "Check that the server is running and reachable."
          }
          action={
            <Button disabled={home.isFetching} onClick={retry}>
              Try again
            </Button>
          }
        />
      ) : data.libraryCount === 0 ? (
        <NoLibraries />
      ) : (
        <>
          <ContinueWatching
            key={JSON.stringify(scope)}
            items={data.continueWatching}
            canHide={data.canHideContinueWatching}
          />
          {data.nextUp.length > 0 ? (
            <Shelf title="Watch Next">
              {data.nextUp.map((item) => {
                const show = item.seriesTitle ?? item.placement?.show.title;
                const code = episodeCode(item.seasonNumber, item);
                return (
                  <CatalogCard
                    key={item.id}
                    item={item}
                    landscape
                    title={show ?? item.title}
                    subtitle={show ? [code, item.title].filter(Boolean).join(" · ") : code}
                    badge={
                      item.isNew ? <span className="new-episode-badge">New episode</span> : null
                    }
                  />
                );
              })}
            </Shelf>
          ) : null}
          {data.continueListening.length > 0 ? (
            <Shelf title="Continue listening">
              {data.continueListening.map((item) => (
                <HomeCard key={item.id} item={item} resume />
              ))}
            </Shelf>
          ) : null}
          <Shelf title="My Media">
            {data.libraries.map((library) => {
              const latest = data.latest.find((row) => row.libraryId === library.id);
              return (
                <LibraryTile
                  key={library.id}
                  library={library}
                  artwork={firstPoster(latest?.items)}
                />
              );
            })}
          </Shelf>
          {data.latest.map((row) => (
            <Shelf
              key={row.libraryId}
              title={`Latest ${row.libraryName}`}
              action={
                <Link
                  className="shelf-link"
                  to="/library/$libraryId"
                  params={{ libraryId: row.libraryId }}
                >
                  See all
                </Link>
              }
            >
              {row.items.map((item) => (
                <HomeCard key={item.id} item={item} />
              ))}
            </Shelf>
          ))}
        </>
      )}
    </div>
  );
};

export const LibraryIndexPage = (): React.ReactElement => {
  const { scope } = useWorkspace();
  const libraries = useLibraries(scope);
  const first = libraries.data?.[0];
  if (first !== undefined)
    return <Navigate to="/library/$libraryId" params={{ libraryId: first.id }} replace />;
  if (libraries.isLoading)
    return (
      <div className="page">
        <PosterGridSkeleton />
      </div>
    );
  return (
    <div className="page">
      <PageHeader title="Library" />
      <NoLibraries />
    </div>
  );
};

export const LoadMore = <Page,>({
  query,
}: {
  readonly query: UseInfiniteQueryResult<InfiniteData<Page>>;
}): React.ReactElement | null => {
  const ref = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    const node = ref.current;
    if (node === null || !hasNextPage || isFetching || isFetchNextPageError) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage();
      },
      { root: node.closest(".main-content"), rootMargin: "0px 0px 600px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetching, isFetchNextPageError]);
  if (!hasNextPage) return null;
  return (
    <div className="load-more" ref={ref}>
      {isFetchNextPageError ? <span role="status">Couldn’t load more titles.</span> : null}
      {query.isFetchingNextPage ? (
        <LoaderCircle className="spinner" aria-label="Loading more titles" size={18} />
      ) : (
        <Button variant="ghost" disabled={isFetching} onClick={() => void fetchNextPage()}>
          {isFetchNextPageError ? "Try again" : "Load more"}
        </Button>
      )}
    </div>
  );
};

const LibraryError = ({ retry }: { readonly retry: () => void }) => (
  <StatusState
    title="Couldn’t load this library"
    message="Check your connection to the server, or whether you still have access."
    action={<Button onClick={retry}>Try again</Button>}
  />
);

const librarySubtitle = (item: CatalogItem, showRating: boolean) => {
  const year = yearOf(item);
  if (!showRating) return year;
  const rating = item.communityRating == null ? "Unrated" : `★ ${item.communityRating.toFixed(1)}`;
  return year === null ? rating : `${year} · ${rating}`;
};

const LibraryGrid = ({
  library,
  preferenceKey,
}: {
  readonly library: LibrarySummary;
  readonly preferenceKey: string;
}): React.ReactElement => {
  const runtime = useRuntime();
  const { account, scope } = useWorkspace();
  const navigate = useNavigate();
  const preferences = useLibraryBrowse(preferenceKey, library);
  const browse = library.supportsBrowsing ? preferences.browse : undefined;
  const client = useQueryClient();
  const libraryKey = [...scope, "items", library.id];
  const items = useInfiniteQuery({
    queryKey: [...libraryKey, browse],
    queryFn: async ({ pageParam }) => {
      const page = await runtime.catalog.items(library.id, pageParam, browse);
      if (page === null) client.removeQueries({ queryKey: libraryKey, type: "inactive" });
      return page;
    },
    placeholderData: keepPreviousData,
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage?.nextCursor,
  });
  const loading = items.isLoading || items.isPlaceholderData;
  const list = useMemo(
    () => items.data?.pages.flatMap((page) => page?.items ?? []) ?? [],
    [items.data],
  );
  if (items.data?.pages.includes(null))
    return (
      <div className="page">
        <LibraryError retry={() => void items.refetch()} />
      </div>
    );
  return (
    <div className="page">
      <PageHeader
        title={library.name}
        subtitle={
          loading || items.data === undefined
            ? "\u00a0"
            : libraryCount(library.kind, list.length, items.hasNextPage)
        }
      />
      {browse ? (
        <LibraryControls
          music={library.kind === "music"}
          genres={items.data?.pages[0]?.genres ?? []}
          preferences={preferences}
        />
      ) : null}
      {items.isRefetchError ? (
        <p role="status">
          Couldn’t refresh this library.{" "}
          <Button variant="ghost" disabled={items.isFetching} onClick={() => void items.refetch()}>
            Try again
          </Button>
        </p>
      ) : null}
      {loading ? (
        <PosterGridSkeleton />
      ) : items.isLoadingError ? (
        <LibraryError retry={() => void items.refetch()} />
      ) : list.length === 0 && preferences.filtered ? (
        <EmptyState
          icon={LibraryBig}
          title="No matching titles"
          message={
            library.kind === "music"
              ? "Try a different availability."
              : "Try a different genre, availability or watch status."
          }
          action={<Button onClick={preferences.clear}>Clear filters</Button>}
        />
      ) : list.length === 0 ? (
        <EmptyState
          icon={LibraryBig}
          title={`${library.name} is empty`}
          message={
            account.role === "admin"
              ? "Add a media folder to this library and run a scan."
              : "Titles will appear here once the administrator adds media."
          }
          action={
            account.role === "admin" ? (
              <Button onClick={() => void navigate({ to: "/admin" })}>Manage libraries</Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <div className="media-grid">
            {list.map((item) => (
              <CatalogCard
                key={item.id}
                item={item}
                subtitle={librarySubtitle(item, browse?.sort === "rating")}
              />
            ))}
          </div>
          <LoadMore query={items} />
        </>
      )}
    </div>
  );
};

export const LibraryPage = (): React.ReactElement => {
  const { libraryId } = useParams({ from: "/library/$libraryId" });
  const { account, scope } = useWorkspace();
  const libraries = useLibraries(scope);
  const library = libraries.data?.find((entry) => entry.id === libraryId);
  if (library !== undefined) {
    const key = `lumen.browse.${JSON.stringify([account.serverId, account.userId, library.id])}`;
    return (
      <LibraryGrid
        key={`${key}.${library.kind}.${library.supportsBrowsing}`}
        preferenceKey={key}
        library={library}
      />
    );
  }
  if (libraries.isLoading)
    return (
      <div className="page">
        <PosterGridSkeleton />
      </div>
    );
  if (libraries.isLoadingError)
    return (
      <div className="page">
        <LibraryError retry={() => void libraries.refetch()} />
      </div>
    );
  // The library belongs to another server or was removed.
  return <Navigate to="/library" replace />;
};

export const SearchPage = (): React.ReactElement => {
  const runtime = useRuntime();
  const { scope } = useWorkspace();
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate({ from: "/search" });
  // The submitted query lives in the URL so returning from the player (or history) restores it.
  const submitted = useSearch({ from: "/search", select: (search) => search.q ?? "" });
  const [query, setQuery] = useState(submitted);
  const [shownQuery, setShownQuery] = useState(submitted);
  if (submitted !== shownQuery) {
    setShownQuery(submitted);
    if (submitted !== query.trim()) setQuery(submitted);
  }
  const submit = useCallback(
    (value: string): void => {
      const next = value.trim();
      void navigate({ search: next === "" ? {} : { q: next }, replace: true });
    },
    [navigate],
  );
  useEffect(() => {
    if (query.trim() === submitted) return;
    const timer = setTimeout(() => submit(query), 250);
    return () => clearTimeout(timer);
  }, [query, submit, submitted]);
  const results = useInfiniteQuery({
    queryKey: [...scope, "search", submitted],
    queryFn: ({ pageParam }) => runtime.catalog.search(submitted, null, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: submitted !== "",
  });
  const items = useMemo(
    () => results.data?.pages.flatMap((page) => page.items) ?? [],
    [results.data],
  );
  return (
    <div className="page">
      <PageHeader title="Search" />
      <Form
        className="search-field"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          submit(query);
        }}
      >
        <SearchIcon aria-hidden="true" size={18} />
        <input
          id="search-input"
          ref={inputRef}
          className="search-input"
          type="text"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search movies, shows, and episodes"
          aria-label="Search your libraries"
          autoComplete="off"
          spellCheck={false}
          // biome-ignore lint/a11y/noAutofocus: Search is the page's only purpose.
          autoFocus={submitted === ""}
        />
        {results.isFetching && !results.isFetchingNextPage ? (
          <LoaderCircle className="spinner search-spinner" aria-hidden="true" size={16} />
        ) : null}
        {query === "" ? null : (
          <Button
            variant="icon"
            size="sm"
            aria-label="Clear search"
            onClick={() => {
              setQuery("");
              submit("");
              inputRef.current?.focus();
            }}
          >
            <X aria-hidden="true" size={15} />
          </Button>
        )}
      </Form>
      {submitted === "" ? (
        <EmptyState
          icon={SearchIcon}
          title="Search your libraries"
          message="Find movies, shows, and episodes by title."
        />
      ) : results.isLoading ? (
        <PosterGridSkeleton count={6} />
      ) : results.isLoadingError ? (
        <StatusState
          title="Search failed"
          message="The server couldn’t complete the search. Try again in a moment."
          action={<Button onClick={() => void results.refetch()}>Try again</Button>}
        />
      ) : items.length === 0 ? (
        <EmptyState
          icon={SearchIcon}
          title={`No results for “${submitted}”`}
          message="Check the spelling or try a shorter search."
        />
      ) : (
        <>
          <p className="results-summary">
            {results.hasNextPage ? `${items.length}+ results` : plural(items.length, "result")}
          </p>
          <div className="media-grid">
            {items.map((item) => (
              <CatalogCard
                key={item.id}
                item={item}
                subtitle={[yearOf(item), kindLabel(item.kind)].filter(Boolean).join(" · ")}
              />
            ))}
          </div>
          <LoadMore query={results} />
        </>
      )}
    </div>
  );
};
