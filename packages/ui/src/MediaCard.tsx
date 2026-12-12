import { Film, Music, Play, Tv } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "./Button";

/** Stable hue for a title, so artwork stand-ins keep their colour between renders. */
export const posterHue = (value: string): number => {
  let hash = 0;
  for (const character of value) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) % 360;
  return hash;
};

const kindIcon = (kind: string | undefined) =>
  kind === "show" || kind === "season" || kind === "episode"
    ? Tv
    : kind === "track" || kind === "album" || kind === "artist"
      ? Music
      : Film;

/** Artwork stand-in: a muted tint derived from the title, with the title set on it. */
export const PosterFallback = ({
  title,
  kind,
  className,
}: {
  readonly title: string;
  readonly kind?: string | undefined;
  readonly className?: string;
}): React.ReactElement => {
  const Icon = kindIcon(kind);
  return (
    <span
      className={`poster-fallback${className === undefined ? "" : ` ${className}`}`}
      style={{ "--poster-hue": posterHue(title) } as React.CSSProperties}
    >
      <Icon aria-hidden="true" size={18} strokeWidth={1.75} />
      <span className="poster-fallback-title">{title}</span>
    </span>
  );
};

export const MediaCard = ({
  title,
  playLabel,
  subtitle,
  detail,
  imageUrl,
  kind,
  landscape = false,
  progress,
  current = false,
  onPlay,
  onOpen,
  action,
  badge,
}: {
  readonly action?: ReactNode;
  /** A mark in the artwork's corner, such as that the item is downloaded. */
  readonly badge?: ReactNode;
  readonly title: string;
  readonly playLabel?: string | undefined;
  readonly subtitle?: string | null | undefined;
  /** A second line under the subtitle. */
  readonly detail?: string | null | undefined;
  readonly imageUrl?: string | null;
  readonly kind?: string | undefined;
  /** 16:9 artwork, such as an episode still, instead of a 2:3 poster. */
  readonly landscape?: boolean;
  /** Watched fraction between 0 and 1. */
  readonly progress?: number | null;
  /** The one card, among those listed with it, for what the viewer has open. */
  readonly current?: boolean;
  readonly onPlay: () => void;
  readonly onOpen: () => void;
}): React.ReactElement => {
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const showImage = imageUrl !== undefined && imageUrl !== null && failedImage !== imageUrl;
  return (
    <article
      className={`media-card${landscape ? " is-landscape" : ""}`}
      aria-current={current ? "true" : undefined}
    >
      <button className="media-card-open" type="button" onClick={onOpen}>
        <span className="media-card-art">
          {showImage ? (
            <img
              className="poster"
              src={imageUrl}
              alt=""
              loading="lazy"
              draggable={false}
              onError={() => setFailedImage(imageUrl)}
            />
          ) : (
            <PosterFallback title={title} kind={kind} />
          )}
          {badge == null ? null : <span className="media-card-badge">{badge}</span>}
          {progress === undefined || progress === null ? null : (
            <span className="media-card-progress" aria-hidden="true">
              <span style={{ width: `${Math.round(Math.min(1, Math.max(0, progress)) * 100)}%` }} />
            </span>
          )}
        </span>
        <span className="media-card-title">{title}</span>
        {subtitle === undefined || subtitle === null ? null : (
          <span className="media-card-subtitle">{subtitle}</span>
        )}
        {detail === undefined || detail === null ? null : (
          <span className="media-card-subtitle">{detail}</span>
        )}
      </button>
      {action == null ? null : <div className="media-card-action">{action}</div>}
      <Button
        className="media-card-play"
        variant="icon"
        onClick={onPlay}
        aria-label={playLabel ?? `Play ${title}`}
      >
        <Play aria-hidden="true" size={18} fill="currentColor" strokeWidth={0} />
      </Button>
    </article>
  );
};
