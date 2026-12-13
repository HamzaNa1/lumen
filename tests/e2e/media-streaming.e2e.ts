import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaFile } from "../../apps/desktop/src/main/media-store/MediaFile";
import { defaultGeometry, MediaStore } from "../../apps/desktop/src/main/media-store/MediaStore";
import { MediaPreload, startupRanges } from "../../apps/desktop/src/main/player/MediaPreload";
import { expect, test } from "./support/server";

const CHUNK = defaultGeometry.chunkBytes;

/**
 * A server holding one file, answering ranges as Lumen's server does. A response that runs past
 * one of `pauses` sends the bytes before it and holds the rest back until that point is
 * released, as a long file is still arriving while the player looks elsewhere in it.
 */
const serveFile = async (media: Buffer, revision: string, pauses: ReadonlyArray<number>) => {
  const starts: number[] = [];
  /** How many responses from each start are still open, unread or not yet answered in full. */
  const open = new Map<number, number>();
  const held = new Map<number, Array<() => void>>();
  const released = new Set<number>();
  const server: HttpServer = createServer((request, response) => {
    const match = /bytes=(\d+)-(\d*)/u.exec(request.headers.range ?? "");
    const start = Number(match?.[1] ?? 0);
    starts.push(start);
    open.set(start, (open.get(start) ?? 0) + 1);
    response.on("close", () => open.set(start, (open.get(start) ?? 1) - 1));
    const end = match?.[2] ? Number(match[2]) : media.length - 1;
    response.writeHead(206, {
      "content-length": String(end - start + 1),
      "content-range": `bytes ${start}-${end}/${media.length}`,
      etag: revision,
    });
    const pause = pauses.find((at) => start < at && at <= end && !released.has(at));
    if (pause === undefined) {
      response.end(media.subarray(start, end + 1));
      return;
    }
    response.write(media.subarray(start, pause));
    held.set(pause, [
      ...(held.get(pause) ?? []),
      () => response.end(media.subarray(pause, end + 1)),
    ]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    starts,
    openFrom: (start: number) => open.get(start) ?? 0,
    release: (pause: number) => {
      released.add(pause);
      for (const send of held.get(pause)?.splice(0) ?? []) send();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
};

/**
 * A link of known speed on a fake clock. Bytes take their time to arrive as they are read, unless
 * they already wait on this side of it, as bytes do that came in while nothing was reading.
 */
const fakeLink = (bytesPerMs: number) => {
  let now = 0;
  let upstream: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const arrived: Uint8Array[] = [];
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  };
  const arrive = async () => {
    if (upstream === null) throw new Error("Nothing was requested");
    const next = await upstream.read();
    if (!next.done) now += next.value.length / bytesPerMs;
    return next;
  };
  return {
    bytesPerMs,
    now: () => now,
    read: (reader: ReadableStreamDefaultReader<Uint8Array>) =>
      serial(async () => {
        upstream = reader;
        const value = arrived.shift();
        return value === undefined ? arrive() : { value, done: false as const };
      }),
    /** Lets `bytes` more arrive without anyone reading them. */
    fill: (bytes: number) =>
      serial(async () => {
        for (let filled = 0; filled < bytes; ) {
          const next = await arrive();
          if (next.done) throw new Error("The response ended while filling the link");
          arrived.push(next.value);
          filled += next.value.length;
        }
      }),
  };
};

/**
 * A file streamed with no cache, as every desktop streams by default: what the player has read
 * is kept in memory only while it is near a reader.
 */
const streamedFile = async (
  sizeBytes: number,
  pauses: ReadonlyArray<number> = [],
  idleFetchMs?: number,
  link?: ReturnType<typeof fakeLink>,
) => {
  const media = randomBytes(sizeBytes);
  const revision = "revision-1";
  const upstream = await serveFile(media, revision, pauses);
  const root = await mkdtemp(join(tmpdir(), "lumen-media-file-"));
  const spec = {
    serverId: "server",
    sourceId: "source",
    revision,
    sizeBytes,
    mimeType: "video/x-matroska",
  };
  // Counts the bytes the file takes from each response, which is what it pulls over the network.
  // As with Electron's fetch, cancelling a body leaves its request open; only the signal ends it.
  const requests: { start: number; bytes: number; ended: Promise<void> }[] = [];
  const taken = new EventEmitter();
  // Where each request the file makes starts, in the order it makes them.
  const asked: number[] = [];
  const fetchImpl = async (input: URL, init: RequestInit) => {
    const start = Number(/bytes=(\d+)/u.exec(new Headers(init.headers).get("range") ?? "")?.[1]);
    asked.push(start);
    const response = await fetch(input, init);
    const upstreamBody = response.body?.getReader();
    if (upstreamBody === undefined) return response;
    let finish = () => {};
    const request = {
      start,
      bytes: 0,
      ended: new Promise<void>((resolve) => {
        finish = resolve;
      }),
    };
    requests.push(request);
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const { value, done } = await (link?.read(upstreamBody) ?? upstreamBody.read());
            if (done) {
              finish();
              controller.close();
              return;
            }
            request.bytes += value.length;
            taken.emit("bytes");
            controller.enqueue(value);
          } catch (cause) {
            finish();
            controller.error(cause);
          }
        },
        cancel() {
          finish();
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: response.status, headers: response.headers });
  };
  const file = await MediaFile.open({
    root,
    spec,
    geometry: defaultGeometry,
    allowSegment: async () => true,
    fetchImpl,
    ...(idleFetchMs === undefined ? {} : { idleFetchMs }),
    ...(link === undefined ? {} : { now: link.now }),
  });
  file.addSource({ origin: upstream.origin, path: "/media", token: "token", kind: "playback" });
  const read = async (start: number, end: number): Promise<Buffer> => {
    const parts: Buffer[] = [];
    for await (const bytes of file.read(start, end, new AbortController().signal))
      parts.push(bytes);
    return Buffer.concat(parts);
  };
  /** Reads from `start` until `bytes` have arrived, then leaves, as a player closes a request. */
  const readThenLeave = async (start: number, bytes: number): Promise<void> => {
    let received = 0;
    for await (const part of file.read(start, sizeBytes, new AbortController().signal)) {
      received += part.length;
      if (received >= bytes) break;
    }
  };
  /** Resolves once the response from `start` has ended or handed the file more than `limit`. */
  const settled = async (start: number, limit: number) => {
    const request = requests.find((candidate) => candidate.start === start);
    if (request === undefined) throw new Error(`No request from ${start}`);
    const overran = (async () => {
      while (request.bytes <= limit) await once(taken, "bytes");
    })();
    await Promise.race([request.ended, overran]);
    return request.bytes;
  };
  return {
    media,
    spec,
    file,
    upstream,
    asked,
    requests,
    read,
    readThenLeave,
    settled,
    dispose: async () => {
      await file.close();
      await upstream.close();
      await rm(root, { recursive: true, force: true });
    },
  };
};

test("a player that reads a file's index at its end can read the start again", async () => {
  // The player opens a Matroska file at the start, reads its index from the end, then seeks back to
  // the first cluster. The start must still be readable after the reader at the end has gone by.
  const stream = await streamedFile(8 * CHUNK, [2.5 * CHUNK]);
  try {
    const { media } = stream;
    await stream.readThenLeave(0, 2 * CHUNK);
    const tail = media.length - 700 * 1024;
    expect((await stream.read(tail, media.length)).equals(media.subarray(tail))).toBe(true);
    const cluster = 7899;
    expect(
      (await stream.read(cluster, cluster + CHUNK)).equals(
        media.subarray(cluster, cluster + CHUNK),
      ),
    ).toBe(true);
  } finally {
    await stream.dispose();
  }
});

test("seeking back to the start after playing on reads the start again", async () => {
  // Playback that has moved on lets go of what is behind it; seeking back must fetch it again.
  const stream = await streamedFile(8 * CHUNK);
  try {
    const { media } = stream;
    await stream.readThenLeave(0, 6 * CHUNK);
    expect((await stream.read(0, CHUNK)).equals(media.subarray(0, CHUNK))).toBe(true);
  } finally {
    await stream.dispose();
  }
});

for (const [direction, left, stays] of [
  ["ahead", 0, 48],
  ["back", 40, 0],
] as const)
  test(`a request the player left behind by seeking ${direction} stops fetching and lets go of its connection`, async () => {
    // Resuming a film: the player reads the header, then opens a request halfway in. Seeking back is the
    // mirror: the request from where it was is now ahead of the only reader. Either way the
    // request left behind must stop instead of holding bytes and a connection nobody uses; a
    // player holds only a few connections to a server, and starves once they are all taken.
    // A fetch no reader is near stops this soon, rather than after the player's ten seconds.
    const stream = await streamedFile(64 * CHUNK, [], 300);
    const staying = stream.file.read(stays * CHUNK, 64 * CHUNK, new AbortController().signal);
    try {
      await stream.readThenLeave(left * CHUNK, 2 * CHUNK);
      await staying.next();
      await expect.poll(() => stream.upstream.openFrom(left * CHUNK)).toBe(0);
      // At most what was read and the window paced ahead of it, 16 MiB without a known bitrate.
      expect(await stream.settled(left * CHUNK, 20 * CHUNK)).toBeLessThanOrEqual(20 * CHUNK);
      // The abandoned window must not accumulate in memory across repeated seeks.
      await stream.readThenLeave(left * CHUNK, CHUNK);
      expect(stream.asked.filter((start) => start === left * CHUNK)).toHaveLength(2);
    } finally {
      await staying.return(undefined);
      await stream.dispose();
    }
  });

test("the memory stream reads a minute ahead even while the decoder is busy", async () => {
  const stream = await streamedFile(72 * CHUNK);
  stream.file.bitrate = CHUNK;
  const reading = stream.file.read(0, stream.media.length, new AbortController().signal);
  try {
    await reading.next();
    await expect.poll(() => stream.file.listenerCount("reader")).toBeGreaterThan(0);
    const seconds = (stream.requests[0]?.bytes ?? 0) / stream.file.bitrate;
    expect(seconds).toBeGreaterThanOrEqual(60);
    expect(seconds).toBeLessThan(62);
  } finally {
    await reading.return(undefined);
    await stream.dispose();
  }
});

test("the network speed of a streamed file is never faster than the link, even after the player paused its fetch", async () => {
  // While the player reads far behind, the fetch waits and the bytes the link sends meanwhile
  // collect in socket buffers. Reading them back takes no time, so they say nothing about the link.
  const link = fakeLink(1_000);
  const stream = await streamedFile(40 * CHUNK, [], undefined, link);
  const samples: { bytes: number; milliseconds: number }[] = [];
  stream.file.on("throughput", (bytes: number, milliseconds: number) =>
    samples.push({ bytes, milliseconds }),
  );
  const reading = stream.file.read(0, 40 * CHUNK, new AbortController().signal);
  try {
    await reading.next();
    // A speed sample can arrive while the fetch is still reading ahead of the player.
    await expect.poll(() => stream.file.listenerCount("reader")).toBeGreaterThan(0);
    expect(samples.length).toBeGreaterThan(0);
    await link.fill(4 * CHUNK);
    for await (const _ of reading);
    for (const { bytes, milliseconds } of samples)
      expect(bytes / milliseconds).toBeLessThanOrEqual(link.bytesPerMs * (1 + 1e-9));
  } finally {
    await reading.return(undefined);
    await stream.dispose();
  }
});

test("the start and end of the next file, preloaded into memory, serve the player without the server", async () => {
  const stream = await streamedFile(20 * CHUNK);
  const preload = new MediaPreload(CHUNK);
  try {
    const { media, spec, file, upstream } = stream;
    const request = {
      origin: upstream.origin,
      path: "/media",
      token: "token",
      durationSeconds: null,
      held: () => false,
    };
    // A file that changed since the server described it is not held at all.
    expect(await preload.start({ ...request, spec: { ...spec, revision: "revision-0" } })).toEqual({
      bytes: 0,
      failed: true,
    });
    // Without a duration, the first 8 MiB and the last 4 MiB are held.
    expect(await preload.start({ ...request, spec })).toEqual({ bytes: 12 * CHUNK, failed: false });
    expect(preload.take({ ...spec, sourceId: "another" })).toBeNull();
    const chunks = preload.take(spec);
    expect(preload.take(spec)).toBeNull();
    expect(await file.adoptMemory(chunks ?? new Map())).toBe(12 * CHUNK);
    const fetched = upstream.starts.length;
    // The way the player opens a file: the start, the index at the end, then the start again.
    await stream.readThenLeave(0, 2 * CHUNK);
    const tail = media.length - 700 * 1024;
    expect((await stream.read(tail, media.length)).equals(media.subarray(tail))).toBe(true);
    expect((await stream.read(0, 8 * CHUNK)).equals(media.subarray(0, 8 * CHUNK))).toBe(true);
    // The player only reached the server for what lies after the preloaded start.
    expect(upstream.starts.slice(fetched).every((start) => start >= 8 * CHUNK)).toBe(true);
    // Once no player reads the file, the preloaded bytes are let go.
    file.letGo();
    expect((await stream.read(0, CHUNK)).equals(media.subarray(0, CHUNK))).toBe(true);
    expect(upstream.starts.slice(fetched)).toContain(0);
  } finally {
    preload.drop();
    await stream.dispose();
  }
});

test("what a player reads before its first frame is fetched at once, to the byte, and kept while it seeks", async () => {
  // The server sends the start of the file and holds the rest back, so the other ranges can
  // only arrive if nothing waits on the start. It holds back the last half megabyte too, so a
  // fetch the seeks started toward the end is still under way when the player leaves.
  const stream = await streamedFile(20 * CHUNK, [64 * 1024, 19.5 * CHUNK]);
  try {
    const { media, file, upstream } = stream;
    const size = media.length;
    const at = Math.round(size * 0.6);
    const ranges = startupRanges(size, 100, 60);
    file.warm(ranges);
    await expect.poll(() => upstream.starts.length).toBe(3);
    expect(upstream.starts.toSorted((a, b) => a - b)).toEqual(
      ranges.map(([start]) => start).toSorted((a, b) => a - b),
    );
    const startsAt = (offset: number) => upstream.starts.filter((start) => start === offset);
    const matches = async (start: number, end: number) =>
      expect((await stream.read(start, end)).equals(media.subarray(start, end))).toBe(true);
    // The way the player resumes a Matroska file: its headers, the index at the end, then the cluster.
    await matches(0, 4096);
    await matches(size - 7000, size - 4000);
    await matches(size - 7000, size);
    // Reopening the index after the probe must not fetch the enclosing chunk.
    expect(stream.asked).not.toContain(19 * CHUNK);
    await matches(at - 100 * 1024, at + 300 * 1024);
    // Seeking around asks for more places than a player may fetch at once.
    for (const chunk of [3, 6, 9, 16]) await stream.readThenLeave(chunk * CHUNK, 64 * 1024);
    // None of that cost the start its fetch, nor the end and resume point their bytes.
    upstream.release(64 * 1024);
    await matches(0, CHUNK);
    await matches(size - 7000, size);
    await matches(at - 100 * 1024, at + 300 * 1024);
    for (const [start] of ranges) expect(startsAt(start)).toHaveLength(1);
    // Once no player reads the file, they are let go.
    const asked = stream.asked.length;
    file.letGo();
    upstream.release(19.5 * CHUNK);
    await matches(size - 7000, size);
    expect(stream.asked.slice(asked)).toEqual([19 * CHUNK]);
  } finally {
    await stream.dispose();
  }
});

test("resuming with exactHead fetches only the requested header prefix and wakes paused fetches on seek", async () => {
  const stream = await streamedFile(40 * CHUNK);
  try {
    const { media, file } = stream;
    file.warm(startupRanges(media.length, 100, 60), { exactHead: true });
    await expect.poll(() => stream.requests.length).toBe(3);
    const headReq = stream.requests.find((r) => r.start === 0);
    expect(headReq).toBeDefined();
    await headReq?.ended;
    expect(headReq?.bytes).toBe(64 * 1024);
    expect((await stream.read(0, 8192)).equals(media.subarray(0, 8192))).toBe(true);
    // A reader opening just ahead of a paused paced fetch wakes it without waiting for the 1 s poll.
    file.letGo();
    const reading = file.read(0, media.length, new AbortController().signal);
    await reading.next();
    await expect.poll(() => file.listenerCount("reader")).toBeGreaterThan(0);
    const cursor = stream.requests.at(-1)?.bytes ?? 0;
    const seekOffset = Math.min(media.length - CHUNK, cursor + CHUNK);
    const before = performance.now();
    const got = await stream.read(seekOffset, seekOffset + 64 * 1024);
    expect(performance.now() - before).toBeLessThan(500);
    expect(got.equals(media.subarray(seekOffset, seekOffset + 64 * 1024))).toBe(true);
    await reading.return(undefined);
  } finally {
    await stream.dispose();
  }
});

test("playing a file again while the cache deletes it keeps the new copy", async () => {
  // Letting go of a streamed file hands it to the cache, which deletes it while the same item
  // can already be playing again, as it does when a viewer replays what just ended.
  const root = await mkdtemp(join(tmpdir(), "lumen-media-store-"));
  const store = await MediaStore.load({ root });
  const spec = {
    serverId: "server",
    sourceId: "source",
    revision: "revision-1",
    sizeBytes: 2 * CHUNK,
    mimeType: "video/mp4",
  };
  try {
    (await store.acquire(spec)).release();
    const replay = await store.acquire(spec);
    await store.enforceCache();
    expect(existsSync(replay.file.directory)).toBe(true);
    replay.release();
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
