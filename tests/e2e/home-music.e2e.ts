import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openDatabase } from "./support/database";
import { expect, type Item, password, repository, test } from "./support/server";

interface Home {
  libraries: { id: string }[];
  latest: { libraryId: string; items: Item[] }[];
  continueWatching: Item[];
  continueListening: Item[];
  nextUp: Item[];
}

test("Home orders and limits the complete catalog after access and availability filtering, and watch marks clear resume", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const movies = await server.library(
    token,
    "movies",
    Array.from({ length: 65 }, (_, index) => `Film ${String(index).padStart(2, "0")}.mp4`),
  );
  const other = await server.library(token, "movies", ["Private.mp4"]);
  const items = await server.items(token, movies.id);
  expect(items).toHaveLength(65);
  const viewer = await server.api<{ id: string }>("/users", {
    token,
    body: {
      username: "viewer",
      displayName: "Viewer",
      password,
      libraryAccess: { scope: "selected", libraryIds: [movies.id] },
    },
  });
  const account = await server.login("viewer");
  const db = openDatabase(server.databasePath);
  try {
    // Fix externally visible chronology without sleeping between 65 independent scans.
    for (const [index, item] of items.entries())
      db.prepare("UPDATE catalog_items SET added_at_ms = ?, updated_at_ms = ? WHERE id = ?").run(
        index + 1,
        index + 1,
        item.id,
      );
    for (const item of items.slice(-14))
      await server.api(`/items/${item.id}/watch-state`, {
        token: account.accessToken,
        method: "PUT",
        body: { positionSeconds: 5, completed: false },
      });
    for (const [index, item] of items.entries())
      db.prepare("UPDATE item_watch_states SET updated_at_ms = ? WHERE item_id = ?").run(
        index + 1,
        item.id,
      );
    const home = await server.api<Home>("/home", { token: account.accessToken });
    expect(home.libraries.map((library) => library.id)).toEqual([movies.id]);
    expect(home.continueWatching).toHaveLength(12);
    expect(home.continueWatching.map((item) => item.id)).toEqual(
      items
        .slice(-12)
        .reverse()
        .map((item) => item.id),
    );
    expect(home.latest[0]?.items).toHaveLength(16);
    expect(home.latest[0]?.items[0]?.id).toBe(items.at(-1)?.id);
    expect(home.latest.some((row) => row.libraryId === other.id)).toBe(false);
    const last = items.at(-1);
    const visibility = (hidden: boolean, status = 200) =>
      server.api("/home/continue-watching", {
        token: account.accessToken,
        method: "PUT",
        body: { itemId: last?.id, hidden },
        status,
      });
    const resumeIds = async (viewerToken = account.accessToken) =>
      (await server.api<Home>("/home", { token: viewerToken })).continueWatching.map(
        (item) => item.id,
      );
    await server.api(`/items/${last?.id}/watch-state`, {
      token,
      method: "PUT",
      body: { positionSeconds: 8, completed: false },
    });
    await visibility(true);
    expect(await resumeIds()).toEqual(
      items
        .slice(-13, -1)
        .reverse()
        .map((item) => item.id),
    );
    expect(await resumeIds(token)).toEqual([last?.id]);
    expect(await server.api(`/items/${last?.id}`, { token: account.accessToken })).toMatchObject({
      watchState: { completed: false, positionSeconds: 5, hiddenFromContinueWatching: true },
    });
    await visibility(false);
    expect(await resumeIds()).toEqual(home.continueWatching.map((item) => item.id));
    await visibility(true);
    const playback = await server.play(account.accessToken, last?.id ?? "");
    const progress = (sequence: number, positionMs: number) =>
      server.api(`/playback/sessions/${playback.sessionId}/progress`, {
        token: account.accessToken,
        status: 200,
        body: { trackId: last?.id, positionMs, durationMs: 20000, sequence },
      });
    await progress(1, 2000);
    expect(await resumeIds()).not.toContain(last?.id);
    await progress(2, 9000);
    expect((await resumeIds())[0]).toBe(last?.id);
    await server.api(`/playback/sessions/${playback.sessionId}`, {
      token: account.accessToken,
      method: "DELETE",
    });
    await server.api(`/items/${last?.id}/watch-state`, {
      token: account.accessToken,
      method: "PUT",
      body: { positionSeconds: 0, completed: true },
    });
    expect(await server.api(`/items/${last?.id}`, { token: account.accessToken })).toMatchObject({
      watchState: { completed: true, positionSeconds: 0 },
    });
    expect(
      (await server.api<Home>("/home", { token: account.accessToken })).latest[0]?.items.map(
        (item) => item.id,
      ),
    ).not.toContain(last?.id);
    await server.api(`/users/${viewer.id}`, {
      token,
      method: "PATCH",
      body: { libraryAccess: { scope: "selected", libraryIds: [] } },
    });
    expect(await server.api("/home", { token: account.accessToken })).toMatchObject({
      libraries: [],
      latest: [],
      continueWatching: [],
      nextUp: [],
    });
    await visibility(true, 403);
    await visibility(false, 403);
    await server.api(`/items/${last?.id}/watch-state`, {
      token: account.accessToken,
      method: "PUT",
      status: 403,
      body: { positionSeconds: 0, completed: false },
    });
  } finally {
    db.close();
  }
});

test("music files are scanned into artists and albums, resumes independently and is pruned from search when removed", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "music", []);
  const albumPath = join(library.path, "E2E Artist", "E2E Album");
  await mkdir(albumPath, { recursive: true });
  for (const [index, title] of ["First Song", "Second Song"].entries())
    execFileSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        join(repository, "tests/fixtures/playback.mp4"),
        "-vn",
        "-c:a",
        "flac",
        "-metadata",
        `title=${title}`,
        "-metadata",
        "artist=E2E Artist",
        "-metadata",
        "album=E2E Album",
        "-metadata",
        `track=${index + 1}`,
        join(albumPath, `${title}.mkv`),
      ],
      { timeout: 15000 },
    );
  await server.scan(token, library.id);
  const search = await server.api<{ items: Item[] }>("/search?q=Song", { token });
  expect(search.items.map((item) => item.title).sort()).toEqual(["First Song", "Second Song"]);
  const song = search.items[0];
  const playback = await server.play(token, song?.id ?? "");
  expect(
    (
      await server.request(playback.streamUrl, {
        headers: { authorization: `Bearer ${playback.grantToken}`, range: "bytes=0-99" },
      })
    ).status,
  ).toBe(206);
  await server.api(`/playback/sessions/${playback.sessionId}/progress`, {
    token,
    status: 200,
    body: { trackId: song?.id, positionMs: 5000, durationMs: 20000, sequence: 1 },
  });
  expect((await server.api<Home>("/home", { token })).continueListening).toEqual([
    expect.objectContaining({ id: song?.id }),
  ]);
  await server.api(`/items/${song?.id}/watch-state`, {
    token,
    method: "PUT",
    body: { positionSeconds: 0, completed: true },
  });
  const home = await server.api<Home>("/home", { token });
  expect(home.continueListening).toEqual([]);
  expect(home.latest.find((row) => row.libraryId === library.id)?.items.length).toBeGreaterThan(0);
  await server.api(`/playback/sessions/${playback.sessionId}`, { token, method: "DELETE" });
  await rm(join(albumPath, "First Song.mkv"));
  await rm(join(albumPath, "Second Song.mkv"));
  await writeFile(join(library.path, "mounted.txt"), "This root is available");
  await server.scan(token, library.id);
  for (const query of ["Song", "E2E Artist", "E2E Album"])
    expect(
      (await server.api<{ items: Item[] }>(`/search?q=${encodeURIComponent(query)}`, { token }))
        .items,
    ).toEqual([]);
  expect(await server.items(token, library.id)).toEqual([]);
});
