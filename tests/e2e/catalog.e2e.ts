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
    // The overlap arrived after the viewer caught up, but is no longer new.
    db.prepare("UPDATE item_watch_states SET updated_at_ms = ? WHERE item_id = ?").run(
      Date.now() - 60 * 86400000,
      pilot?.id ?? null,
    );
    db.prepare("UPDATE catalog_items SET added_at_ms = ? WHERE id = ?").run(
      Date.now() - 31 * 86400000,
      overlap?.id ?? null,
    );
  } finally {
    db.close();
  }
  expect(await next()).toMatchObject({ item: { id: overlap?.id } });
  expect(await server.api("/home", { token })).toMatchObject({
    nextUp: [{ id: overlap?.id, isNew: false }],
  });
  await mark(combined);
  expect(await next()).toMatchObject({ item: { id: after?.id } });
  expect(await server.api("/home", { token })).toMatchObject({
    nextUp: [expect.objectContaining({ id: after?.id })],
  });
  await server.scan(token, library.id, "full");
  await server.restart();
  expect(await next()).toMatchObject({ item: { id: after?.id } });
  const browse = (filters: string) =>
    server.api<{ items: Item[] }>(`/items?libraryId=${library.id}&${filters}`, { token });
  expect((await browse("watch=unwatched&availability=available")).items).toEqual(shows);
  expect((await browse("availability=unavailable")).items).toEqual([]);
  await mark(seasons[0]);
  await mark(seasons[1]);
  expect((await browse("watch=unwatched")).items).toEqual([]);
  await server.api(`/items/${pilot?.id}/watch-state`, {
    token,
    method: "PUT",
    body: { positionSeconds: 7, completed: false },
  });
  expect((await browse("watch=unwatched")).items).toHaveLength(1);
  await mark(pilot);
  expect(await next()).toEqual({ item: null });
  expect(await server.api(`/items/${after?.id}`, { token })).toMatchObject({
    watchState: { completed: true, positionSeconds: 0 },
  });
});

test("Home puts a returning show ahead of a full backlog only for its viewer", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "shows", [
    "Serial/Season 1/Serial S01E01 - Pilot.mp4",
    ...Array.from({ length: 24 }, (_, i) => [
      `Backlog ${i}/Season 1/Backlog S01E01 - Opening.mp4`,
      `Backlog ${i}/Season 1/Backlog S01E02 - Sequel.mp4`,
    ]).flat(),
  ]);
  const viewer = await server.api<{ id: string }>("/users", {
    token,
    body: {
      username: "viewer",
      displayName: "Viewer",
      password,
      libraryAccess: { scope: "selected", libraryIds: [library.id] },
    },
  });
  const account = await server.login("viewer");
  const home = async (accessToken = account.accessToken) =>
    (await server.api<{ nextUp: (Item & { isNew: boolean })[] }>("/home", { token: accessToken }))
      .nextUp;
  const db = openDatabase(server.databasePath);
  try {
    // The viewer caught up two years ago and started 24 other shows since.
    db.prepare(`INSERT INTO item_watch_states (user_id, item_id, completed, updated_at_ms)
      SELECT ?, id, 1, CASE WHEN title = 'Pilot' THEN ? ELSE ? END FROM catalog_items
      WHERE library_id = ? AND kind = 'episode' AND index_number = 1`).run(
      viewer.id,
      Date.now() - 730 * 86400000,
      Date.now(),
      library.id,
    );
  } finally {
    db.close();
  }
  expect((await home()).map((item) => item.title)).toEqual(Array(24).fill("Sequel"));
  await server.media(library.path, "Serial/Season 2/Serial S02E02 - Finale.mp4");
  await server.media(library.path, "Serial/Season 2/Serial S02E01 - Return.mp4");
  await server.media(library.path, "Backlog 0/Season 1/Backlog S01E03 - Later.mp4");
  await server.scan(token, library.id);
  const [first, ...rest] = await home();
  expect(first).toMatchObject({
    title: "Return",
    seriesTitle: "Serial",
    seasonNumber: 2,
    indexNumber: 1,
    isNew: true,
    placement: { next: { title: "Finale" } },
  });
  expect(rest.map((item) => item.title)).toEqual(Array(23).fill("Sequel"));
  expect(rest.every((item) => !item.isNew)).toBe(true);
  expect(await home(token)).toEqual([]);

  await server.api(`/items/${first?.id}/watch-state`, {
    token: account.accessToken,
    method: "PUT",
    body: { positionSeconds: 0, completed: true },
  });
  expect((await home())[0]).toMatchObject({ title: "Finale", isNew: false });
  await server.api(`/users/${viewer.id}`, {
    token,
    method: "PATCH",
    body: { libraryAccess: { scope: "selected", libraryIds: [] } },
  });
  expect(await home()).toEqual([]);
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
  await watch(third, 7);
  expect(await home()).toMatchObject({
    nextUp: [],
    continueWatching: [{ id: third?.id, resumePositionSeconds: 7 }],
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
  const available = `/items?libraryId=${library.id}&availability=available`;
  await server.api(available, { token: viewer.accessToken, status: 403 });
  expect(await server.api(available, { token })).toMatchObject({ items: [] });
  expect(
    await server.api(`/items?libraryId=${library.id}&availability=unavailable`, { token }),
  ).toMatchObject({ items: [film] });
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
  expect(await server.api(available, { token })).toMatchObject({ items: [film] });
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

test("library browsing filters before paging and breaks sort ties across the authorized catalog", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", [
    "Alpha.mp4",
    "Beta (2019).mp4",
    "Gamma (1998).mp4",
    "Zulu (2019).mp4",
  ]);
  const [alpha, beta, gamma, zulu] = await server.items(token, library.id);
  if (!alpha || !beta || !gamma || !zulu) throw new Error("Missing movies");
  const other = await server.library(token, "movies", ["Hidden.mp4"]);
  const [hidden] = await server.items(token, other.id);
  const metadata = (id: string, genres: string[], communityRating: number) =>
    server.api(`/items/${id}/metadata`, {
      token,
      method: "PATCH",
      body: { genres, communityRating },
    });
  await metadata(hidden?.id ?? "", ["Private"], 10);
  await metadata(beta.id, ["Drama"], 7);
  await metadata(gamma.id, ["Dramatic"], 7);
  await metadata(zulu.id, [" drama ", "Sci-Fi"], 9);
  const db = openDatabase(server.databasePath);
  try {
    db.prepare(
      "UPDATE catalog_items SET added_at_ms = CASE WHEN id = ? THEN 2 ELSE 1 END WHERE library_id = ?",
    ).run(gamma.id, library.id);
  } finally {
    db.close();
  }
  await server.api("/users", {
    token,
    body: {
      username: "viewer",
      displayName: "Viewer",
      password,
      libraryAccess: { scope: "selected", libraryIds: [library.id] },
    },
  });
  const viewer = await server.login("viewer");
  const browse = (params: string, accessToken = viewer.accessToken) =>
    server.api<{ items: Item[]; nextCursor: string | null; genres?: string[] }>(
      `/items?${params}`,
      { token: accessToken },
    );
  const titles = async (params: string) => (await browse(params)).items.map((item) => item.title);
  const rating = "sort=rating&direction=desc&limit=2";
  const first = await browse(rating);
  expect(first.items.map((item) => item.id)).toEqual([zulu.id, beta.id]);
  expect(first.genres).toEqual(["Drama", "Dramatic", "Sci-Fi"]);
  expect(first.nextCursor).toBeTruthy();
  const last = await browse(`${rating}&cursor=${first.nextCursor}`);
  expect(last.items.map((item) => item.id)).toEqual([gamma.id, alpha.id]);
  expect(last.nextCursor).toBeNull();
  expect(await titles("sort=year&direction=asc")).toEqual(["Gamma", "Beta", "Zulu", "Alpha"]);
  expect(await titles("sort=rating&direction=asc")).toEqual(["Beta", "Gamma", "Zulu", "Alpha"]);
  expect(await titles("sort=added&direction=desc&limit=1")).toEqual(["Gamma"]);
  expect(await titles("sort=title&direction=desc&genre=DRAMA")).toEqual(["Zulu", "Beta"]);
  await server.api(`/items/${beta.id}/watch-state`, {
    token,
    method: "PUT",
    body: { positionSeconds: 0, completed: true },
  });
  const filters = `libraryId=${library.id}&watch=unwatched&genre=Drama&availability=available`;
  expect((await browse(filters, token)).items.map((item) => item.id)).toEqual([zulu.id]);
  expect(await titles(filters)).toEqual(["Beta", "Zulu"]);
  await server.api("/items?sort=bogus", { token, status: 400 });
});
