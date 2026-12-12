import { rename, rm, symlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { openDatabase } from "./support/database";
import { expect, type Item, password, test } from "./support/server";

test("real scans discover, skip, re-probe, move and delete files without losing watch state", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", ["Arrival (2016).MKV", "Heat (1995).mp4"]);
  const first = await server.items(token, library.id);
  expect(first.map((item) => item.title).sort()).toEqual(["Arrival", "Heat"]);
  const arrival = first.find((item) => item.title === "Arrival");
  expect(arrival).toBeDefined();
  await server.api(`/items/${arrival?.id}/watch-state`, {
    token,
    method: "PUT",
    body: { positionSeconds: 7, completed: false },
  });
  expect(await server.scan(token, library.id)).toMatchObject({
    stats: { discovered: 2, unchanged: 2, skipped: 2, probesEnqueued: 0 },
  });
  const offline = `${library.path}-offline`;
  await rename(library.path, offline);
  await server.scan(token, library.id, "full");
  expect(await server.api(`/items/${arrival?.id}`, { token })).toMatchObject({
    sources: [{ available: false }],
    watchState: { positionSeconds: 7 },
  });
  await rename(offline, library.path);
  await server.scan(token, library.id);
  expect(await server.api(`/items/${arrival?.id}`, { token })).toMatchObject({
    sources: [{ available: true }],
    watchState: { positionSeconds: 7 },
  });
  await rename(
    join(library.path, "Arrival (2016).MKV"),
    join(library.path, "Arrival renamed (2016).MKV"),
  );
  expect(await server.scan(token, library.id)).toMatchObject({
    stats: { moved: 1, missing: 0, probesEnqueued: 0 },
  });
  expect(await server.api(`/items/${arrival?.id}`, { token })).toMatchObject({
    watchState: { positionSeconds: 7 },
  });
  await utimes(join(library.path, "Heat (1995).mp4"), new Date(1_000_000), new Date(1_000_000));
  expect(await server.scan(token, library.id)).toMatchObject({
    stats: { changed: 1, probesEnqueued: 1 },
  });
  await server.media(library.path, "replacement.tmp");
  await rename(join(library.path, "replacement.tmp"), join(library.path, "Heat (1995).mp4"));
  expect(await server.scan(token, library.id)).toMatchObject({
    stats: { changed: 1, probesEnqueued: 1 },
  });
  await symlink(join(library.path, "Heat (1995).mp4"), join(library.path, "Forbidden.mp4"));
  expect(await server.scan(token, library.id, "full")).toMatchObject({
    stats: { discovered: 2, probesEnqueued: 2 },
  });
  await rm(join(library.path, "Heat (1995).mp4"));
  expect(await server.scan(token, library.id)).toMatchObject({ stats: { missing: 1 } });
  expect(await server.scan(token, library.id)).toMatchObject({ stats: { missing: 0 } });
  expect(await server.items(token, library.id)).toHaveLength(1);
  await server.api(`/libraries/${library.id}`, { token, method: "DELETE" });
  expect(await server.api("/libraries", { token })).toEqual([]);
  await server.api(`/items/${arrival?.id}`, { token, status: 404 });
  const results = await server.api<{ items: Item[] }>("/search?q=Arrival", { token });
  expect(results.items).toEqual([]);
});

test("episode ranges, seasons, next-up and manual watch state survive a full rescan and restart", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "shows", [
    "Serial (2021)/Season 1/Serial S01E01 - Pilot.mp4",
    "Serial (2021)/Season 1/Serial S01E02-E03 - Together.mp4",
    "Serial (2021)/Season 1/Serial S01E03 - Overlap.mp4",
    "Serial (2021)/Season 2/Serial S02E01 - Return.mp4",
  ]);
  const shows = await server.items(token, library.id);
  expect(shows).toHaveLength(1);
  const show = shows[0];
  expect(show).toMatchObject({ title: "Serial", kind: "show" });
  const seasons = (await server.api<{ items: Item[] }>(`/items/${show?.id}/children`, { token }))
    .items;
  expect(seasons.map((item) => item.indexNumber)).toEqual([1, 2]);
  const episodes = (
    await Promise.all(
      seasons.map(
        async (season) =>
          (
            await server.api<{ items: Item[] }>(`/items/${season.id}/children`, { token })
          ).items,
      ),
    )
  ).flat();
  expect(episodes.map((item) => [item.indexNumber, item.indexNumberEnd])).toEqual([
    [1, null],
    [2, 3],
    [3, null],
    [1, null],
  ]);
  const [pilot, combined, overlap, after] = episodes;
  // Every episode comes with its place in the show, so playing it needs no lookup.
  expect(pilot).toMatchObject({
    placement: {
      show: { id: show?.id, title: "Serial" },
      seasonNumber: 1,
      seasonYear: 2021,
      previous: null,
      next: { id: combined?.id },
    },
  });
  expect(after).toMatchObject({
    placement: { seasonNumber: 2, previous: { id: overlap?.id }, next: null },
  });
  expect(await server.api(`/items/${after?.id}`, { token })).toMatchObject({
    item: { placement: { show: { id: show?.id }, previous: { id: overlap?.id } } },
  });
  const next = () => server.api(`/items/${show?.id}/next-up`, { token });
  expect(await next()).toMatchObject({ item: { id: pilot?.id } });
  const mark = (item: Item | undefined) =>
    server.api(`/items/${item?.id}/watch-state`, {
      token,
      method: "PUT",
      body: { positionSeconds: 0, completed: true },
    });
  await mark(pilot);
  expect(await next()).toMatchObject({ item: { id: combined?.id } });
  expect(await server.api(`/items/${combined?.id}/adjacent-episodes`, { token })).toMatchObject({
    previous: { id: pilot?.id, placement: { next: { id: combined?.id } } },
    next: { id: after?.id, placement: { previous: { id: overlap?.id } } },
  });
  expect(await server.api(`/items/${after?.id}/adjacent-episodes`, { token })).toMatchObject({
    previous: { id: overlap?.id },
    next: null,
  });
  const db = openDatabase(server.databasePath);
  try {
    db.prepare(
      `UPDATE media_source_availability SET is_available = 0
       WHERE source_id IN (SELECT source_id FROM catalog_item_sources WHERE item_id = ?)`,
    ).run(combined?.id ?? null);
  } finally {
    db.close();
  }
  expect(await next()).toMatchObject({ item: { id: overlap?.id } });
  await mark(combined);
  expect(await next()).toMatchObject({ item: { id: after?.id } });
  expect(await server.api("/home", { token })).toMatchObject({
    nextUp: [expect.objectContaining({ id: after?.id })],
  });
  await server.scan(token, library.id, "full");
  await server.restart();
  expect(await next()).toMatchObject({ item: { id: after?.id } });
  await mark(seasons[1]);
  expect(await next()).toEqual({ item: null });
  expect(await server.api(`/items/${after?.id}`, { token })).toMatchObject({
    watchState: { completed: true, positionSeconds: 0 },
  });
});

test("show next-up follows Home past a skipped episode and keeps the resume position", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(
    token,
    "shows",
    [
      "Serial/Season 1/Serial S01E01 - Pilot.mp4",
      "Serial/Season 1/Serial S01E02 - Detour.mp4",
      "Serial/Season 1/Serial S01E03 - Return.mp4",
      "Serial/Season 1/Serial S01E04 - Finale.mp4",
    ],
    {
      "Serial/backdrop.webp": "still.webp",
      "Serial/Season 1/Serial S01E04 - Finale-thumb.png": "still.png",
    },
  );
  const [show] = await server.items(token, library.id);
  const children = async (item: Item | undefined) =>
    (await server.api<{ items: Item[] }>(`/items/${item?.id}/children`, { token })).items;
  const [season] = await children(show);
  const [first, skipped, third, finale] = await children(season);
  const next = () => server.api(`/items/${show?.id}/next-up`, { token });
  const home = () => server.api("/home", { token });
  const watch = (item: Item | undefined, positionSeconds = 0) =>
    server.api(`/items/${item?.id}/watch-state`, {
      token,
      method: "PUT",
      body: { positionSeconds, completed: positionSeconds === 0 },
    });

  expect(await home()).toMatchObject({ nextUp: [] });
  expect(await next()).toMatchObject({ item: { id: first?.id } });
  const { item: series } = await server.api<{
    item: { backdropId: string; backdropRevision: string };
  }>(`/items/${show?.id}`, { token });
  expect(series.backdropId).toBeTruthy();
  await watch(first);
  expect(await home()).toMatchObject({
    nextUp: [
      { id: skipped?.id, artworkId: series.backdropId, artworkRevision: series.backdropRevision },
    ],
  });
  await watch(third);
  const { item: episode } = await server.api<{
    item: { artworkId: string; artworkRevision: string };
  }>(`/items/${finale?.id}`, { token });
  expect(episode.artworkId).toBeTruthy();
  expect(await home()).toMatchObject({
    nextUp: [
      { id: finale?.id, artworkId: episode.artworkId, artworkRevision: episode.artworkRevision },
    ],
  });
  expect(await next()).toMatchObject({ item: { id: finale?.id } });

  await watch(finale, 7);
  const resume = { id: finale?.id, resumePositionSeconds: 7 };
  expect(await home()).toMatchObject({ nextUp: [], continueWatching: [resume] });
  await server.api("/home/continue-watching", {
    token,
    method: "PUT",
    body: { itemId: finale?.id, hidden: true },
  });
  expect(await home()).toMatchObject({ nextUp: [], continueWatching: [] });
  expect(await next()).toMatchObject({ item: resume });

  await watch(finale);
  expect(await next()).toEqual({ item: null });
  expect((await children(season))[1]).toMatchObject({ id: skipped?.id, completed: false });
});

test("an unavailable folder blocks new grants only when no other source can play", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", ["Film.mp4"]);
  const [film] = await server.items(token, library.id);
  if (!film) throw new Error("Missing scanned film");
  await server.api("/users", {
    token,
    body: {
      username: "viewer",
      displayName: "Viewer",
      password,
      libraryAccess: { scope: "selected", libraryIds: [] },
    },
  });
  const viewer = await server.login("viewer");
  await rename(library.path, `${library.path}-offline`);
  await server.scan(token, library.id);
  const body = { trackId: film.id };
  await server.api("/playback/sessions", { token: viewer.accessToken, body, status: 403 });
  const failure = await server.api("/playback/sessions", { token, body, status: 409 });
  expect(failure).toMatchObject({ code: "media_unavailable" });
  expect(JSON.stringify(failure)).not.toContain(library.path);
  await server.api("/downloads", { token, body: { itemId: film.id }, status: 409 });

  const other = join(server.root, "other");
  await server.media(other, "Backup.mp4");
  await server.api(`/libraries/${library.id}/roots`, {
    token,
    body: { id: crypto.randomUUID(), libraryId: library.id, path: other, priority: 1 },
  });
  await server.scan(token, library.id);
  const backup = (await server.items(token, library.id)).find((item) => item.title === "Backup");
  if (!backup) throw new Error("Missing backup");
  const db = openDatabase(server.databasePath);
  try {
    expect(db.prepare("SELECT count(*) AS n FROM playback_sessions").get()).toEqual({ n: 0 });
    db.prepare("UPDATE catalog_item_sources SET item_id=?, is_primary=0 WHERE item_id=?").run(
      film.id,
      backup.id,
    );
  } finally {
    db.close();
  }
  const session = await server.play(token, film.id);
  const media = await server.request(session.streamUrl, {
    headers: { authorization: `Bearer ${session.grantToken}`, range: "bytes=0-9" },
  });
  expect(media.status).toBe(206);
  expect(await server.api("/downloads", { token, body: { itemId: film.id } })).toMatchObject({
    streamPath: session.streamUrl,
  });

  await rename(`${library.path}-offline`, library.path);
  await server.scan(token, library.id);
  await server.api(`/playback/sessions/${session.sessionId}/progress`, {
    token,
    status: 200,
    body: { trackId: film.id, positionMs: 7000, durationMs: 20000, sequence: 1 },
  });
  expect(await server.api(`/items/${film.id}`, { token })).toMatchObject({
    watchState: { positionSeconds: 7 },
  });
});
