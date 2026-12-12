import { posterHue } from "@lumen/ui";
import { Mic2 } from "lucide-react";
import { type CSSProperties, useState } from "react";
import { useArtwork } from "../Workspace";

export function Cover({
  title,
  artworkId,
  artist = false,
}: {
  title: string;
  artworkId: string | null;
  artist?: boolean;
}) {
  const url = useArtwork(!artworkId || artist ? null : { id: artworkId, revision: null }, 220);
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span
      aria-hidden="true"
      className={artist ? "music-cover artist-cover" : "music-cover"}
      style={{ "--hue": posterHue(title) } as CSSProperties}
    >
      {url && failed !== url ? (
        <img alt="" loading="lazy" src={url} onError={() => setFailed(url)} />
      ) : artist ? (
        <Mic2 size="40%" strokeWidth={1.2} />
      ) : (
        <span className="record" />
      )}
    </span>
  );
}
