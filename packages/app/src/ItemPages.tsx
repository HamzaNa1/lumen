import {
  type ArtworkRef,
  backdropOf,
  type CatalogItem,
  type CatalogItemDetails,
  catalogItemOf as catalogItem,
  firstUnwatchedEpisode,
  MEDIA_UNAVAILABLE_MESSAGE,
  posterOf,
} from "@lumen/contracts";
import { Button, PosterFallback, posterHue, StatusState } from "@lumen/ui";
import { type UseQueryResult, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useCanGoBack, useNavigate, useParams, useRouter } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Play, Star } from "lucide-react";
import { type ReactNode, useState } from "react";
import { LoadMore } from "./BrowsePages";
import {
  DeviceOnly,
  DownloadAllButton,
  DownloadButton,
  ShowDownloadRuleMenu,
  useDownloadEntry,
} from "./Downloads";
import {
  episodeCode,
  episodeCount,
  episodeSubtitle,
  formatClock,
  formatReleaseDate,
  kindLabel,
  metadataList,
  plural,
  runtimeOf,
} from "./format";
import { ItemSettings } from "./ItemSettings";
import { TrackDetails } from "./music/MusicPages";
import { useRuntime } from "./Runtime";
import {
  ARTWORK_SIZE,
  CatalogCard,
  itemDetailsQuery,
  itemPage,
  PosterGridSkeleton,
  useArtwork,
  useWorkspace,
  WatchedButton,
} from "./Workspace";

const playableKinds = new Set(["movie", "episode", "track"]);

const useItemDetails = (itemId: string | null | undefined) => {
  const runtime = useRuntime();
  const { scope } = useWorkspace();
  return useQuery({ ...itemDetailsQuery(runtime, scope, itemId), staleTime: 0 });
};

const useChildren = (parentId: string) => {
  const runtime = useRuntime();
  const { scope } = useWorkspace();
  return useInfiniteQuery({
    queryKey: [...scope, "children", parentId],
    queryFn: ({ pageParam }) => runtime.catalog.itemChildren(parentId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
};

const yearOf = (year: number | null): string | null => (year === null ? null : String(year));

/** Plays `item`, or resumes it: an episode by naming it, anything else from where it stopped. */
const PlayButton = ({
  item,
  seasonNumber,
}: {
  readonly item: CatalogItem;
  /** The season of an episode, for naming the episode it resumes. */
  readonly seasonNumber?: number | null | undefined;
}): React.ReactElement => {
  const { playItem } = useWorkspace();
  const resume = item.resumePositionSeconds ?? 0;
  const episode = item.kind === "episode" ? episodeCode(seasonNumber, item) : null;
  return (
    <Button variant="primary" size="lg" onClick={() => playItem(item)}>
      <Play aria-hidden="true" size={16} fill="currentColor" strokeWidth={0} />
      {resume <= 0
        ? "Play"
        : episode === null
          ? `Resume from ${formatClock(resume)}`
          : `Resume ${episode}`}
    </Button>
  );
};

const MediaActions = ({
  details,
  seasonNumber,
}: {
  readonly details: UseQueryResult<CatalogItemDetails> & { readonly data: CatalogItemDetails };
  readonly seasonNumber?: number | null | undefined;
}): React.ReactElement => {
  const item = catalogItem(details.data);
  const download = useDownloadEntry(item.id);
  const { sources } = details.data;
  const unavailable = sources.length > 0 && sources.every((source) => source.available === false);
  return (
    <>
      {unavailable && download?.status !== "completed" ? (
        <>
          <span className="media-unavailable" role="status">
            {details.isRefetchError
              ? "Couldn’t check media availability. Try again."
              : MEDIA_UNAVAILABLE_MESSAGE}
          </span>
          <Button
            variant="primary"
            size="lg"
            disabled={details.isFetching}
            onClick={() => void details.refetch()}
          >
            Check again
          </Button>
        </>
      ) : (
        <PlayButton item={item} seasonNumber={seasonNumber} />
      )}
      {playableKinds.has(item.kind) ? (
        <>
          {item.kind === "track" ? null : <WatchedButton item={item} />}
          {!unavailable || download !== null ? (
            <DeviceOnly>
              <DownloadButton item={item} entry={download} />
            </DeviceOnly>
          ) : null}
        </>
      ) : null}
    </>
  );
};

/** Returns to the previous page, or to `fallback` when this page was the first one opened. */
const BackButton = ({ fallback }: { readonly fallback: () => void }): React.ReactElement => {
  const router = useRouter();
  const canGoBack = useCanGoBack();
  return (
    <Button
      variant="icon"
      className="details-back"
      aria-label="Back"
      title="Back"
      onClick={() => (canGoBack ? router.history.back() : fallback())}
    >
      <ChevronLeft aria-hidden="true" size={18} />
    </Button>
  );
};

const DetailsHeader = ({
  details,
  meta,
  fallbackBackdrop,
  landscape = false,
  eyebrow,
  actions,
  onBack,
}: {
  readonly details: CatalogItemDetails;
  readonly meta: ReadonlyArray<string | null>;
  /** Hero artwork when the item has no backdrop of its own, such as its show's. */
  readonly fallbackBackdrop?: ArtworkRef | null;
  /** Show the item's artwork as a 16:9 still instead of a poster. */
  readonly landscape?: boolean;
  /** Links to the item's parents. */
  readonly eyebrow?: ReactNode;
  readonly actions?: ReactNode;
  readonly onBack: () => void;
}): React.ReactElement => {
  const { item } = details;
  const [failedImages, setFailedImages] = useState<ReadonlyArray<string>>([]);
  const poster = useArtwork(posterOf(item), ARTWORK_SIZE.card);
  const backdrop = useArtwork(backdropOf(item) ?? fallbackBackdrop, ARTWORK_SIZE.page);
  const usable = (url: string | null): url is string => url !== null && !failedImages.includes(url);
  const markFailed = (url: string): void => setFailedImages((previous) => [...previous, url]);
  const posterUrl = usable(poster) ? poster : null;
  const heroUrl = usable(backdrop) ? backdrop : posterUrl;
  const genres = metadataList(item.genresJson);
  return (
    <header className={`details-header${landscape ? " is-landscape" : ""}`}>
      <div
        className={`details-hero${heroUrl === null ? " is-tinted" : ""}`}
        style={{ "--poster-hue": posterHue(item.title) } as React.CSSProperties}
      >
        {heroUrl === null ? null : (
          <img
            className={`details-hero-image${heroUrl === posterUrl ? " is-poster" : ""}`}
            src={heroUrl}
            alt=""
            draggable={false}
            onError={() => markFailed(heroUrl)}
          />
        )}
      </div>
      <BackButton fallback={onBack} />
      <div className="details-body">
        <div className="details-poster">
          {posterUrl === null ? (
            <PosterFallback title={item.title} kind={item.kind} />
          ) : (
            <img src={posterUrl} alt="" draggable={false} onError={() => markFailed(posterUrl)} />
          )}
        </div>
        <div className="details-main">
          {eyebrow === undefined ? null : (
            <nav className="details-eyebrow" aria-label="Breadcrumb">
              {eyebrow}
            </nav>
          )}
          <h1 className="details-title">{item.title}</h1>
          <div className="details-meta">
            {meta
              .filter((part): part is string => part !== null)
              .map((part) => (
                <span className="details-meta-part" key={part}>
                  {part}
                </span>
              ))}
            {item.contentRating ? <span className="rating-badge">{item.contentRating}</span> : null}
            {item.communityRating == null ? null : (
              <span className="details-score">
                <Star aria-hidden="true" size={13} fill="currentColor" strokeWidth={0} />
                {item.communityRating.toFixed(1)}
              </span>
            )}
          </div>
          {genres.length === 0 ? null : (
            <ul className="details-genres" aria-label="Genres">
              {genres.map((genre) => (
                <li key={genre}>{genre}</li>
              ))}
            </ul>
          )}
          <div className="details-actions">{actions}</div>
        </div>
      </div>
    </header>
  );
};

const DetailsInfo = ({ details }: { readonly details: CatalogItemDetails }): React.ReactElement => {
  const { account } = useWorkspace();
  const { item } = details;
  const studios = metadataList(item.studiosJson);
  const tags = metadataList(item.tagsJson);
  const facts = [
    item.releaseDate ? (["Released", formatReleaseDate(item.releaseDate)] as const) : null,
    studios.length > 0
      ? ([studios.length === 1 ? "Studio" : "Studios", studios.join(", ")] as const)
      : null,
    tags.length > 0 ? (["Tags", tags.join(", ")] as const) : null,
  ].filter((fact) => fact !== null);
  return (
    <div className="details-info">
      {item.overview ? (
        <p className="details-overview">{item.overview}</p>
      ) : (
        <p className="details-overview is-empty">
          {!details.metadataProviderConfigured && account.role === "admin"
            ? "No description yet. Add a TMDb API key under Administration → Libraries to fetch descriptions and artwork."
            : "No description available."}
        </p>
      )}
      {facts.length === 0 ? null : (
        <dl className="details-facts">
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
};

const DetailsSection = ({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}): React.ReactElement => (
  <section className="details-section" aria-label={title}>
    <h2>{title}</h2>
    {children}
  </section>
);

/** Placeholder while an item page loads, or the error when it can't. */
const DetailsPending = ({
  query,
  landscape = false,
}: {
  readonly query: UseQueryResult<CatalogItemDetails>;
  readonly landscape?: boolean;
}): React.ReactElement =>
  query.isError ? (
    <div className="page">
      <StatusState
        title="Couldn’t load this title"
        message="It may have been removed, or the server may be unreachable."
        action={<Button onClick={() => void query.refetch()}>Try again</Button>}
      />
    </div>
  ) : (
    <div className="details-page is-loading" role="status" aria-label="Loading">
      <header className={`details-header${landscape ? " is-landscape" : ""}`}>
        <div className="details-hero" />
        <div className="details-body">
          <div className="details-poster" />
          <div className="details-main">
            <span className="details-title-skeleton" />
            <span className="details-meta-skeleton" />
          </div>
        </div>
      </header>
    </div>
  );

const ListError = ({ onRetry }: { readonly onRetry: () => void }): React.ReactElement => (
  <StatusState
    title="Couldn’t load episodes"
    message="Check your connection to the server, then try again."
    action={<Button onClick={onRetry}>Try again</Button>}
  />
);

const MovieDetails = ({ itemId }: { readonly itemId: string }): React.ReactElement => {
  const { account } = useWorkspace();
  const navigate = useNavigate();
  const details = useItemDetails(itemId);
  if (details.data === undefined) return <DetailsPending query={details} />;
  const { item } = details.data;
  if (item.kind === "track")
    return (
      <TrackDetails item={catalogItem(details.data)} actions={<MediaActions details={details} />} />
    );
  return (
    <div className="details-page">
      <DetailsHeader
        details={details.data}
        meta={[
          yearOf(item.year),
          item.kind === "movie" ? null : kindLabel(item.kind),
          runtimeOf(item.durationSeconds),
        ]}
        onBack={() =>
          void navigate({ to: "/library/$libraryId", params: { libraryId: item.libraryId } })
        }
        actions={
          <>
            {playableKinds.has(item.kind) ? <MediaActions details={details} /> : null}
            {item.kind === "movie" && account.role === "admin" ? (
              <ItemSettings
                itemId={item.id}
                kind="movie"
                title={item.title}
                metadataProviderConfigured={details.data.metadataProviderConfigured}
              />
            ) : null}
          </>
        }
      />
      <DetailsInfo details={details.data} />
    </div>
  );
};

const ShowDetails = ({ itemId }: { readonly itemId: string }): React.ReactElement => {
  const runtime = useRuntime();
  const { account, scope } = useWorkspace();
  const navigate = useNavigate();
  const details = useItemDetails(itemId);
  const nextUp = useQuery({
    queryKey: [...scope, "next-up", itemId],
    queryFn: () => runtime.catalog.nextUp(itemId),
  });
  const children = useChildren(itemId);
  if (details.data === undefined) return <DetailsPending query={details} />;
  const { item } = details.data;
  const childList = children.data?.pages.flatMap((page) => page.items) ?? [];
  const seasons = childList.filter((child) => child.kind === "season");
  // Episodes outside a season folder belong to the show itself.
  const looseEpisodes = childList.filter((child) => child.kind === "episode");
  const next = nextUp.data ?? null;
  const seasonNumber = (seasonId: string | null | undefined): number | null =>
    seasons.find((season) => season.id === seasonId)?.indexNumber ?? null;
  return (
    <div className="details-page">
      <DetailsHeader
        details={details.data}
        meta={[
          yearOf(item.year),
          kindLabel(item.kind),
          seasons.length === 0 ? null : plural(seasons.length, "season"),
        ]}
        onBack={() =>
          void navigate({ to: "/library/$libraryId", params: { libraryId: item.libraryId } })
        }
        actions={
          <>
            {next === null ? null : (
              <PlayButton
                item={next}
                seasonNumber={next.placement?.seasonNumber ?? seasonNumber(next.parentId)}
              />
            )}
            <DeviceOnly>
              <ShowDownloadRuleMenu show={{ id: item.id, title: item.title }} />
            </DeviceOnly>
            {account.role === "admin" ? (
              <ItemSettings
                itemId={item.id}
                kind="show"
                title={item.title}
                metadataProviderConfigured={details.data.metadataProviderConfigured}
              />
            ) : null}
          </>
        }
      />
      <DetailsInfo details={details.data} />
      {nextUp.isLoading && (children.data === undefined || childList.length > 0) ? (
        <DetailsSection title="Next up">
          <PosterGridSkeleton count={1} landscape />
        </DetailsSection>
      ) : next === null ? null : (
        <DetailsSection title="Next up">
          <div className="episode-grid">
            <CatalogCard
              item={next}
              subtitle={episodeSubtitle(next, seasonNumber(next.parentId))}
              landscape
            />
          </div>
        </DetailsSection>
      )}
      {children.isLoading ? (
        <DetailsSection title="Seasons">
          <PosterGridSkeleton count={6} />
        </DetailsSection>
      ) : children.isError ? (
        <DetailsSection title="Seasons">
          <ListError onRetry={() => void children.refetch()} />
        </DetailsSection>
      ) : childList.length === 0 ? (
        <DetailsSection title="Seasons">
          <p className="details-empty">No episodes have been scanned yet.</p>
        </DetailsSection>
      ) : (
        <>
          {seasons.length === 0 ? null : (
            <DetailsSection title="Seasons">
              <div className="media-grid">
                {seasons.map((season) => (
                  <CatalogCard key={season.id} item={season} subtitle={yearOf(season.year)} />
                ))}
              </div>
            </DetailsSection>
          )}
          {looseEpisodes.length === 0 ? null : (
            <DetailsSection title="Episodes">
              <div className="episode-grid">
                {looseEpisodes.map((episode) => (
                  <CatalogCard
                    key={episode.id}
                    item={episode}
                    subtitle={episodeSubtitle(episode, null)}
                    landscape
                  />
                ))}
              </div>
            </DetailsSection>
          )}
          <div className="details-section">
            <LoadMore query={children} />
          </div>
        </>
      )}
    </div>
  );
};

const SeasonDetails = ({ itemId }: { readonly itemId: string }): React.ReactElement => {
  const navigate = useNavigate();
  const details = useItemDetails(itemId);
  const show = useItemDetails(details.data?.item.parentId);
  const episodes = useChildren(itemId);
  if (details.data === undefined) return <DetailsPending query={details} />;
  const { item } = details.data;
  const showItem = show.data?.item;
  const list = episodes.data?.pages.flatMap((page) => page.items) ?? [];
  const more = episodes.hasNextPage;
  const count = episodeCount(list);
  // The season's next episode, or its first again once all of it is watched.
  const next = firstUnwatchedEpisode(list) ?? (more ? null : (list[0] ?? null));
  return (
    <div className="details-page">
      <DetailsHeader
        details={details.data}
        fallbackBackdrop={showItem == null ? null : backdropOf(showItem)}
        eyebrow={
          showItem === undefined ? null : (
            <Link to="/show/$itemId" params={{ itemId: showItem.id }}>
              {showItem.title}
            </Link>
          )
        }
        meta={[
          yearOf(item.year),
          episodes.data === undefined
            ? null
            : `${count}${more ? "+" : ""} ${count === 1 && !more ? "episode" : "episodes"}`,
        ]}
        onBack={() =>
          void navigate(
            item.parentId === null
              ? { to: "/library/$libraryId", params: { libraryId: item.libraryId } }
              : { to: "/show/$itemId", params: { itemId: item.parentId } },
          )
        }
        actions={
          <>
            {next === null ? null : <PlayButton item={next} seasonNumber={item.indexNumber} />}
            <WatchedButton item={catalogItem(details.data)} />
            <DeviceOnly>
              <DownloadAllButton items={list} label="Download season" />
            </DeviceOnly>
          </>
        }
      />
      <DetailsInfo details={details.data} />
      <DetailsSection title="Episodes">
        {episodes.isLoading ? (
          <PosterGridSkeleton count={6} landscape />
        ) : episodes.isError ? (
          <ListError onRetry={() => void episodes.refetch()} />
        ) : list.length === 0 ? (
          <p className="details-empty">No episodes have been scanned yet.</p>
        ) : (
          <>
            <div className="episode-grid">
              {list.map((episode) => (
                <CatalogCard
                  key={episode.id}
                  item={episode}
                  subtitle={episodeSubtitle(episode, item.indexNumber)}
                  landscape
                />
              ))}
            </div>
            <LoadMore query={episodes} />
          </>
        )}
      </DetailsSection>
    </div>
  );
};

const EpisodeDetails = ({ itemId }: { readonly itemId: string }): React.ReactElement => {
  const navigate = useNavigate();
  const details = useItemDetails(itemId);
  // Episodes usually sit in a season, but may belong to the show directly.
  const parent = useItemDetails(details.data?.item.parentId);
  const season = parent.data?.item.kind === "season" ? parent.data.item : undefined;
  const seasonShow = useItemDetails(season?.parentId);
  const show = season === undefined ? parent.data?.item : seasonShow.data?.item;
  if (details.data === undefined) return <DetailsPending query={details} landscape />;
  const { item } = details.data;
  return (
    <div className="details-page">
      <DetailsHeader
        details={details.data}
        landscape
        fallbackBackdrop={show == null ? null : backdropOf(show)}
        eyebrow={
          show?.kind !== "show" ? null : (
            <>
              <Link to="/show/$itemId" params={{ itemId: show.id }}>
                {show.title}
              </Link>
              {season === undefined ? null : (
                <>
                  <ChevronRight aria-hidden="true" size={13} />
                  <Link to="/season/$itemId" params={{ itemId: season.id }}>
                    {season.title}
                  </Link>
                </>
              )}
            </>
          )
        }
        meta={[
          episodeCode(season?.indexNumber, item),
          runtimeOf(item.durationSeconds),
          yearOf(item.year),
        ]}
        onBack={() =>
          void navigate(
            parent.data === undefined
              ? { to: "/library/$libraryId", params: { libraryId: item.libraryId } }
              : itemPage(parent.data.item),
          )
        }
        actions={
          <MediaActions details={details} seasonNumber={item.seasonNumber ?? season?.indexNumber} />
        }
      />
      <DetailsInfo details={details.data} />
    </div>
  );
};

// Keyed by item so moving between items of the same kind starts from fresh state.
export const ItemPage = (): React.ReactElement => {
  const { itemId } = useParams({ from: "/item/$itemId" });
  return <MovieDetails key={itemId} itemId={itemId} />;
};

export const ShowPage = (): React.ReactElement => {
  const { itemId } = useParams({ from: "/show/$itemId" });
  return <ShowDetails key={itemId} itemId={itemId} />;
};

export const SeasonPage = (): React.ReactElement => {
  const { itemId } = useParams({ from: "/season/$itemId" });
  return <SeasonDetails key={itemId} itemId={itemId} />;
};

export const EpisodePage = (): React.ReactElement => {
  const { itemId } = useParams({ from: "/episode/$itemId" });
  return <EpisodeDetails key={itemId} itemId={itemId} />;
};
