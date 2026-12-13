import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { ChunkMap, FetchLike } from "@lumen/client";
import type { PlayableMedia } from "@lumen/contracts";

export { PLAYBACK_AHEAD_SECONDS } from "../shared/playback";

/** One revision of one file on one server: the unit bytes are kept and shared under. */
export interface MediaSpec {
  readonly serverId: string;
  readonly sourceId: string;
  readonly revision: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
}

/** The file a server described, or null when it said too little for its bytes to be kept. */
export const mediaSpecOf = (
  serverId: string | null,
  sourceId: string,
  media: PlayableMedia | undefined,
): MediaSpec | null =>
  serverId === null ||
  media?.revision === undefined ||
  media.sizeBytes === null ||
  media.sizeBytes <= 0
    ? null
    : {
        serverId,
        sourceId,
        revision: media.revision,
        sizeBytes: media.sizeBytes,
        mimeType: media.mimeType ?? "application/octet-stream",
      };

export const mediaKey = (spec: Pick<MediaSpec, "serverId" | "sourceId" | "revision">): string =>
  `${spec.serverId}/${spec.sourceId}/${createHash("sha256").update(spec.revision).digest("hex").slice(0, 24)}`;

/** Asks for bytes [start, end) of a file, exactly as stored. */
export const rangeRequest = (
  token: string,
  start: number,
  end: number,
  signal: AbortSignal,
): RequestInit => ({
  headers: {
    authorization: `Bearer ${token}`,
    range: `bytes=${start}-${end - 1}`,
    "accept-encoding": "identity",
  },
  redirect: "manual",
  signal,
});

/** Whether a 206 response holds bytes [start, end) of this revision and no other. */
export const servesRange = (
  response: Response,
  spec: Pick<MediaSpec, "revision" | "sizeBytes">,
  start: number,
  end: number,
): boolean => {
  const etag = response.headers.get("etag");
  return (
    (etag === null || etag === spec.revision) &&
    response.headers.get("content-range") === `bytes ${start}-${end - 1}/${spec.sizeBytes}`
  );
};

/** The part of a held file used while playing it. */
export interface MediaFile
  extends Pick<
    EventEmitter<{
      throughput: [bytes: number, milliseconds: number];
      failure: [cause: Error];
    }>,
    "on" | "off"
  > {
  readonly spec: MediaSpec;
  readonly complete: boolean;
  readonly pins: number;
  bitrate: number | null;
  read(
    start: number,
    end: number,
    signal: AbortSignal,
    options?: { readonly prefetch?: boolean },
  ): AsyncGenerator<Buffer>;
  heldRanges(): ReadonlyArray<readonly [number, number]>;
  adoptMemory(chunks: ReadonlyMap<number, Buffer>): Promise<number>;
  addSource(source: { origin: string; path: string; token: string; kind: "playback" }): () => void;
  warm(ranges: ReadonlyArray<readonly [number, number]>, options: { exactHead: boolean }): void;
}

export interface MediaStore {
  readonly geometry: { readonly chunkBytes: number };
  readonly fetchImpl: FetchLike;
  find(spec: MediaSpec): { readonly disk: Pick<ChunkMap, "has"> } | null;
  acquire(spec: MediaSpec): Promise<{ readonly file: MediaFile; readonly release: () => void }>;
}
