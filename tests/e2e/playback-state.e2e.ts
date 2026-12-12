import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  nextChapterStart,
  type PlayerSession,
  previousChapterStart,
  resolveTrackSelection,
} from "@lumen/contracts";
import { addChapters, encode } from "./support/encode";
import { expect, type Item, password, repository, test } from "./support/server";

test("progress sequencing and manual watch state survive restart and reject stale and foreign sessions", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", ["Film.mp4"]);
  const item = (await server.items(token, library.id))[0];
  expect(item).toBeDefined();
  const playback = await server.play(token, item?.id ?? "");
  const path = `/playback/sessions/${playback.sessionId}`;
  const progress = (sequence: number, positionMs: number, session = path) =>
    server.api(`${session}/progress`, {
      token,
      status: 200,
      body: { trackId: item?.id, positionMs, durationMs: 20000, sequence },
    });
  const watchState = () => server.api(`/items/${item?.id}`, { token });
  await server.api(`${path}/heartbeat`, {
    token,
    status: 200,
    body: { state: "paused", activeTrackId: item?.id, errorCode: null },
  });
  expect(await progress(2, 4999)).toMatchObject({ positionMs: 4999 });
  expect(await progress(1, 7000)).toMatchObject({ positionMs: 4999 });
  expect(await watchState()).toMatchObject({ watchState: null });
  expect(await server.api("/home", { token })).toMatchObject({ continueWatching: [] });
  await progress(3, 7000);
  await progress(4, 2000);
  expect(await watchState()).toMatchObject({
    watchState: { positionSeconds: 7, completed: false },
  });
  await server.api(`/items/${item?.id}/watch-state`, {
    token,
    method: "PUT",
    body: { positionSeconds: 0, completed: true },
  });
  await server.restart();
  await progress(5, 8000);
  expect(await watchState()).toMatchObject({ watchState: { positionSeconds: 0, completed: true } });
  const replacement = await server.play(token, item?.id ?? "");
  const nextPath = `/playback/sessions/${replacement.sessionId}`;
  await progress(1, 0, nextPath);
  expect(await watchState()).toMatchObject({ watchState: { positionSeconds: 0, completed: true } });
  await progress(2, 5000, nextPath);
  await progress(6, 9000);
  expect(await watchState()).toMatchObject({
    watchState: { positionSeconds: 5, completed: false },
  });
  await server.api("/users", {
    token,
    body: { username: "other", displayName: "Other", password, libraryAccess: { scope: "all" } },
  });
  const other = await server.login("other");
  await server.api(`${path}/heartbeat`, {
    token: other.accessToken,
    status: 403,
    body: { state: "playing", activeTrackId: item?.id, errorCode: null },
  });
  await server.api(path, { token, method: "DELETE" });
  await server.api(`${path}/heartbeat`, {
    token,
    status: 409,
    body: { state: "playing", activeTrackId: item?.id, errorCode: null },
  });
});

test("a short clip can finish before five seconds and still be marked unwatched", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", ["Clip.mp4"]);
  const [clip] = await server.items(token, library.id);
  const { sessionId } = await server.play(token, clip?.id ?? "");
  const progress = (sequence: number, positionMs: number, durationMs: number | null) =>
    server.api(`/playback/sessions/${sessionId}/progress`, {
      token,
      status: 200,
      body: { trackId: clip?.id, positionMs, durationMs, sequence },
    });
  const details = () => server.api(`/items/${clip?.id}`, { token });
  await progress(1, 2000, null);
  await progress(2, 3599, 4000);
  expect(await details()).toMatchObject({ watchState: null });
  await progress(3, 3600, 4000);
  expect(await details()).toMatchObject({ watchState: { completed: true } });
  await server.api(`/items/${clip?.id}/watch-state`, {
    token,
    method: "PUT",
    body: { positionSeconds: 0, completed: false },
  });
  await progress(4, 4000, 4000);
  expect(await details()).toMatchObject({ watchState: { completed: false, positionSeconds: 0 } });
});

test("track and quality preferences and per-title choices persist across devices and reject foreign streams", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", ["Film.mp4", "Other.mp4"]);
  const [film, other] = await server.items(token, library.id);
  expect(
    (await server.api<{ capabilities: Record<string, boolean> }>("/server")).capabilities,
  ).toMatchObject({ qualityMemory: true });
  expect(await server.api("/me/track-preferences", { token })).toEqual({
    audioLanguage: "en",
    subtitleLanguage: null,
    quality: "original",
  });
  await server.api("/me/track-preferences", {
    token,
    method: "PATCH",
    body: { subtitleLanguage: "fr" },
  });
  await server.api("/me/track-preferences", { token, method: "PATCH", body: { quality: "auto" } });
  expect(await server.api("/me/track-preferences", { token })).toEqual({
    audioLanguage: "en",
    subtitleLanguage: "fr",
    quality: "auto",
  });
  const playback = await server.play(token, film?.id ?? "");
  const second = await server.play(token, other?.id ?? "");
  const audio = playback.streams.find((stream) => stream.kind === "audio");
  const foreign = second.streams.find((stream) => stream.kind === "audio");
  expect(audio).toBeDefined();
  const choice = `/playback/sessions/${playback.sessionId}/track-choice`;
  await server.api(choice, { token, method: "PUT", body: { kind: "audio", choice: audio?.id } });
  await server.api(choice, { token, method: "PUT", body: { kind: "subtitle", choice: "off" } });
  await server.api(choice, { token, method: "PUT", body: { kind: "quality", choice: "480p" } });
  await server.api(choice, {
    token,
    method: "PUT",
    status: 400,
    body: { kind: "quality", choice: audio?.id },
  });
  await server.api(choice, {
    token,
    method: "PUT",
    status: 400,
    body: { kind: "audio", choice: foreign?.id },
  });
  const device = await server.login();
  expect(await server.play(device.accessToken, film?.id ?? "")).toMatchObject({
    trackMemory: {
      preferences: { audioLanguage: "en", subtitleLanguage: "fr", quality: "auto" },
      audio: { streamId: audio?.id },
      subtitle: "off",
      quality: "480p",
    },
  });
  await server.api(choice, {
    token: device.accessToken,
    method: "PUT",
    status: 403,
    body: { kind: "audio", choice: null },
  });
  await server.restart();
  const revisited = await server.play(token, film?.id ?? "");
  expect(revisited).toMatchObject({
    trackMemory: { audio: { streamId: audio?.id }, subtitle: "off", quality: "480p" },
  });
  expect(await server.play(token, other?.id ?? "")).toMatchObject({
    trackMemory: { quality: null },
  });
  const reset = `/playback/sessions/${revisited.sessionId}/track-choice`;
  expect(
    await server.api(reset, { token, method: "PUT", body: { kind: "audio", choice: null } }),
  ).toMatchObject({ audio: null, subtitle: "off" });
  expect(
    await server.api(reset, { token, method: "PUT", body: { kind: "subtitle", choice: null } }),
  ).toMatchObject({ audio: null, subtitle: null, quality: "480p" });
  expect(
    await server.api(reset, { token, method: "PUT", body: { kind: "quality", choice: null } }),
  ).toMatchObject({ quality: null });
  await server.api("/me/track-preferences", {
    token,
    method: "PATCH",
    status: 400,
    body: { audioLanguage: "not a language" },
  });
  await server.api("/me/track-preferences", {
    token,
    method: "PATCH",
    status: 400,
    body: { quality: "best" },
  });
});

test("an untagged track chosen in one episode follows its position into episodes laid out alike", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "shows", []);
  const subtitles = join(server.root, "subtitles.srt");
  await writeFile(subtitles, "1\n00:00:00,000 --> 00:00:19,000\nE2E subtitles\n");
  const season = join(library.path, "Show", "Season 1");
  await mkdir(season, { recursive: true });
  // Like a disc rip: subtitle tracks with no language or title, told apart only by their place.
  const episode = (name: string, audio: number, subtitleTracks: number) =>
    encode(
      [
        ...["-v", "error", "-i", join(repository, "tests/fixtures/playback.mp4"), "-i", subtitles],
        ...["-map", "0:v"],
        ...Array.from({ length: audio }, () => ["-map", "0:a"]).flat(),
        ...Array.from({ length: subtitleTracks }, () => ["-map", "1:s"]).flat(),
        ...["-c", "copy"],
      ],
      join(season, name),
    );
  await episode("Show S01E01.mkv", 1, 2);
  // An extra audio track moves the subtitles to other ordinals without changing their order.
  await episode("Show S01E02.mkv", 2, 2);
  await episode("Show S01E03.mkv", 1, 3);
  await server.scan(token, library.id);
  const children = async (id: string | undefined) =>
    (await server.api<{ items: Item[] }>(`/items/${id}/children`, { token })).items;
  const [show] = await server.items(token, library.id);
  const [seasonItem] = await children(show?.id);
  const episodes = await children(seasonItem?.id);
  const play = (item: Item | undefined) =>
    server.api<PlayerSession>("/playback/sessions", { token, body: { trackId: item?.id } });
  const subtitleIds = (session: PlayerSession) =>
    session.streams.filter((stream) => stream.kind === "subtitle").map((stream) => stream.id);
  const selected = (session: PlayerSession) =>
    resolveTrackSelection(session.streams, session.sourceId, session.trackMemory).subtitle?.id ??
    null;

  const first = await play(episodes[0]);
  expect(selected(first)).toBeNull();
  expect(
    await server.api(`/playback/sessions/${first.sessionId}/track-choice`, {
      token,
      method: "PUT",
      body: { kind: "subtitle", choice: subtitleIds(first)[1] },
    }),
  ).toMatchObject({
    subtitle: { language: null, title: null, position: { index: 1, count: 2 } },
  });
  const second = await play(episodes[1]);
  expect(selected(second)).toBe(subtitleIds(second)[1]);
  expect(selected(await play(episodes[2]))).toBeNull();

  const memory = second.trackMemory;
  if (memory?.subtitle == null || memory.subtitle === "off") throw new Error("No saved subtitle");
  const { position: _, ...unplaced } = memory.subtitle;
  const tagged = second.streams.map((stream) =>
    stream.id === subtitleIds(second)[0] ? { ...stream, language: "eng" } : stream,
  );
  expect(
    [
      resolveTrackSelection(second.streams, second.sourceId, { ...memory, subtitle: unplaced }),
      resolveTrackSelection(tagged, second.sourceId, memory),
    ].map((selection) => selection.subtitle),
    "a choice an older server saved, and a file whose tracks are tagged, keep no untagged choice",
  ).toEqual([null, null]);
});

test("a playback session preloads one other item's bytes, never converts them, and loses them with the session or the viewer's access", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  expect(
    (await server.api<{ capabilities: Record<string, boolean> }>("/server")).capabilities,
  ).toMatchObject({ preload: true });
  const movies = await server.library(token, "movies", ["Film.mp4"]);
  const extras = await server.library(token, "movies", ["Other.mp4", "Third.mp4"]);
  const hidden = await server.library(token, "movies", ["Hidden.mp4"]);
  const [film] = await server.items(token, movies.id);
  const extra = await server.items(token, extras.id);
  const other = extra.find((item) => item.title === "Other");
  const third = extra.find((item) => item.title === "Third");
  const [secret] = await server.items(token, hidden.id);
  const viewer = await server.api<{ id: string }>("/users", {
    token,
    body: {
      username: "viewer",
      displayName: "Viewer",
      password,
      libraryAccess: { scope: "selected", libraryIds: [movies.id, extras.id] },
    },
  });
  const viewerToken = (await server.login("viewer")).accessToken;
  const playback = await server.play(viewerToken, film?.id ?? "");
  const path = `/playback/sessions/${playback.sessionId}`;
  const preload = (itemId: string | undefined, status = 200, as = viewerToken) =>
    server.api<{ itemId: string; streamPath: string; media: { revision?: string } }>(
      `${path}/preload`,
      { token: as, status, body: { itemId } },
    );
  const fetchStatus = async (streamPath: string, query = "") =>
    (
      await server.request(`${streamPath}${query}`, {
        headers: { authorization: `Bearer ${playback.grantToken}`, range: "bytes=0-9" },
      })
    ).status;
  const heartbeat = () =>
    server.api(`${path}/heartbeat`, {
      token: viewerToken,
      status: 200,
      body: { state: "playing", activeTrackId: film?.id, errorCode: null },
    });

  const next = await preload(other?.id);
  expect(next).toMatchObject({ itemId: other?.id, media: { revision: expect.any(String) } });
  expect(await fetchStatus(next.streamPath)).toBe(206);
  expect(await fetchStatus(next.streamPath, "?transcode=1"), "preloads never convert").toBe(400);
  expect(await fetchStatus(next.streamPath, "/adaptive/0/master.m3u8")).toBe(400);
  expect(await fetchStatus(playback.streamUrl)).toBe(206);
  await preload(other?.id, 403, token);
  await preload(secret?.id, 403);
  await server.api(`/playback/sessions/${crypto.randomUUID()}/preload`, {
    token: viewerToken,
    status: 404,
    body: { itemId: other?.id },
  });

  // One preload at a time; the item that plays keeps its grant.
  const replaced = await preload(third?.id);
  expect(await fetchStatus(next.streamPath)).toBe(404);
  expect(await fetchStatus(replaced.streamPath)).toBe(206);
  expect(await fetchStatus(playback.streamUrl)).toBe(206);

  // Losing the preloaded item's library ends its grant, not the playback.
  await server.api(`/users/${viewer.id}`, {
    token,
    method: "PATCH",
    status: 200,
    body: { libraryAccess: { scope: "selected", libraryIds: [movies.id] } },
  });
  await heartbeat();
  expect(await fetchStatus(replaced.streamPath)).toBe(404);
  expect(await fetchStatus(playback.streamUrl)).toBe(206);
  await preload(third?.id, 403);

  // A session that goes idle drops its preload, which would otherwise count as its own item.
  await server.api(`/users/${viewer.id}`, {
    token,
    method: "PATCH",
    status: 200,
    body: { libraryAccess: { scope: "selected", libraryIds: [movies.id, extras.id] } },
  });
  const idle = await preload(other?.id);
  const idleHeartbeat = () =>
    server.api(`${path}/heartbeat`, {
      token: viewerToken,
      status: 200,
      body: { state: "paused", activeTrackId: null, errorCode: null },
    });
  await idleHeartbeat();
  await idleHeartbeat();
  expect(await fetchStatus(idle.streamPath, "?transcode=1")).toBe(404);
  expect(await fetchStatus(idle.streamPath)).toBe(404);
  expect(await fetchStatus(playback.streamUrl)).toBe(206);
  await preload(other?.id, 409);

  await server.api(path, { token: viewerToken, method: "DELETE" });
  await preload(film?.id, 409);
});

test("a file's chapters reach its playback sessions and download tickets, once each after a rescan", async ({
  server,
  admin,
}) => {
  const token = admin.accessToken;
  const library = await server.library(token, "movies", []);
  // Matroska keeps a chapter without a title, which MP4 drops.
  await addChapters(await server.media(library.path, "Film.mkv"), [
    [0, 5000, "Opening"],
    [5000, 12000, null],
    [12000, 20000, "Credits"],
  ]);
  await server.scan(token, library.id);
  const [item] = await server.items(token, library.id);
  const chapters = [
    { title: "Opening", startSeconds: 0, endSeconds: 5 },
    { title: "Chapter 2", startSeconds: 5, endSeconds: 12 },
    { title: "Credits", startSeconds: 12, endSeconds: 20 },
  ];
  expect((await server.play(token, item?.id ?? "")).chapters).toEqual(chapters);
  await server.scan(token, library.id, "full");
  expect((await server.play(token, item?.id ?? "")).chapters).toEqual(chapters);
  expect(
    await server.api<{ chapters: unknown }>("/downloads", { token, body: { itemId: item?.id } }),
  ).toMatchObject({ chapters });

  const [plain] = await server.items(
    token,
    (await server.library(token, "movies", ["Plain.mp4"])).id,
  );
  expect((await server.play(token, plain?.id ?? "")).chapters).toEqual([]);
});

test("chapter steps restart the chapter playing, then go to the one before it", () => {
  const chapters = [
    { title: "Opening", startSeconds: 0, endSeconds: 90 },
    { title: "Part A", startSeconds: 90, endSeconds: 600 },
    { title: "Credits", startSeconds: 600, endSeconds: 660 },
  ];
  const steps = (position: number) => [
    previousChapterStart(chapters, position),
    nextChapterStart(chapters, position),
  ];
  expect(steps(0)).toEqual([null, 90]);
  expect(steps(45)).toEqual([0, 90]);
  // A player lands just short of where it was sent.
  expect(steps(89.6)).toEqual([0, 600]);
  expect(steps(91)).toEqual([0, 600]);
  expect(steps(300)).toEqual([90, 600]);
  expect(steps(630)).toEqual([600, null]);
  expect(previousChapterStart(chapters.slice(1), 30)).toBeNull();
});
