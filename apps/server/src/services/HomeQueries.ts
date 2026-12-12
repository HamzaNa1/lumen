import { sql } from "drizzle-orm";

const homeArtwork = (column: "id" | "revision") => {
  const value = column === "id" ? sql`a.artwork_id` : sql`art.content_hash`;
  return sql`coalesce(
    (SELECT ${value} FROM catalog_item_artwork a JOIN artwork art ON art.id = a.artwork_id
      WHERE a.item_id = i.id AND a.role IN ('poster', 'still')
      ORDER BY a.role DESC LIMIT 1),
    CASE WHEN i.kind = 'episode' THEN (
      SELECT ${value} FROM catalog_item_artwork a JOIN artwork art ON art.id = a.artwork_id
      WHERE a.item_id = CASE WHEN p.kind = 'show' THEN p.id ELSE g.id END
        AND a.role IN ('backdrop', 'poster') ORDER BY a.role LIMIT 1
    ) END
  )`;
};

// Shared projection keeps every home query scoped to this viewer before ranking or limiting.
export const homeItems = (userId: string, libraryIds: ReadonlyArray<string>) => sql`
  SELECT i.id, i.library_id AS libraryId, i.parent_id AS parentId, i.title, i.kind,
    i.duration_seconds * 1000 AS durationMs, i.year, i.index_number AS indexNumber,
    i.index_number_end AS indexNumberEnd,
    i.added_at_ms AS addedAtMs,
    CASE WHEN w.completed = 1 THEN NULL ELSE w.position_seconds END AS resumePositionSeconds,
    w.hidden_from_continue_watching AS hidden, coalesce(w.completed, 0) AS completed, w.updated_at_ms AS activity,
    CASE WHEN p.kind = 'show' THEN p.id WHEN p.kind = 'season' THEN g.id END AS showId,
    CASE WHEN p.kind = 'show' THEN p.title WHEN p.kind = 'season' THEN g.title END AS seriesTitle,
    CASE WHEN p.kind = 'season' THEN p.id END AS seasonId,
    CASE WHEN p.kind = 'season' THEN p.index_number ELSE 1 END AS seasonNumber,
    ${homeArtwork("id")} AS artworkId, ${homeArtwork("revision")} AS artworkRevision,
    EXISTS (SELECT 1 FROM catalog_item_sources cs
      JOIN media_sources ms ON ms.id = cs.source_id AND ms.library_id = i.library_id
      JOIN tracks t ON t.source_id = ms.id AND t.library_id = i.library_id
      JOIN library_roots r ON r.id = ms.root_id AND r.is_enabled = 1
      LEFT JOIN media_source_availability av ON av.source_id = ms.id
      LEFT JOIN library_root_states rs ON rs.root_id = r.id
      WHERE cs.item_id = i.id AND coalesce(av.is_available, 1) = 1
        AND coalesce(rs.is_available, 1) = 1) AS available
  FROM catalog_items i
  LEFT JOIN item_watch_states w ON w.item_id = i.id AND w.user_id = ${userId}
  LEFT JOIN catalog_items p ON p.id = i.parent_id AND p.library_id = i.library_id
  LEFT JOIN catalog_items g ON g.id = p.parent_id AND g.library_id = i.library_id AND g.kind = 'show'
  WHERE i.library_id IN (${sql.join(
    libraryIds.map((id) => sql`${id}`),
    sql`, `,
  )})
`;

export const homeCardColumns = sql`id, libraryId, parentId, title, kind, durationMs, year,
  indexNumber, indexNumberEnd, resumePositionSeconds, artworkId, artworkRevision, seriesTitle, seasonNumber`;

const nextUpCandidates = (
  userId: string,
  libraryIds: ReadonlyArray<string>,
  showId?: string,
) => sql`
  WITH items AS (${homeItems(userId, libraryIds)}),
  episodes AS (
    SELECT *, coalesce(indexNumberEnd, indexNumber) AS lastNumber FROM items
    WHERE kind = 'episode' AND showId IS NOT NULL AND seasonNumber > 0
      ${showId === undefined ? sql`` : sql`AND showId = ${showId}`}
  ),
  shows AS (
    SELECT showId, max(activity) FILTER (WHERE completed = 1 OR resumePositionSeconds > 0) AS lastActivity
    FROM episodes GROUP BY showId
    ${showId === undefined ? sql`HAVING lastActivity IS NOT NULL` : sql``}
  ),
  watched AS (
    SELECT *, row_number() OVER (PARTITION BY showId ORDER BY seasonNumber DESC, lastNumber DESC, id DESC) AS watchedRank
    FROM episodes WHERE completed = 1
  ),
  -- A candidate must reach past the furthest watched episode, so a file of episodes a finished
  -- combined file covered is passed over. One that also repeats watched episodes ranks by the
  -- first episode it adds, behind an entry starting at that episode.
  candidates AS (
    SELECT e.*, a.lastActivity,
      max(e.resumePositionSeconds) OVER (PARTITION BY e.showId) AS pendingResume,
      row_number() OVER (PARTITION BY e.showId ORDER BY e.seasonNumber,
        CASE WHEN e.seasonNumber = w.seasonNumber AND e.indexNumber <= w.lastNumber
          THEN w.lastNumber + 1 ELSE e.indexNumber END,
        e.indexNumber DESC, e.lastNumber, e.id) AS nextRank
    FROM episodes e JOIN shows a ON a.showId = e.showId
    LEFT JOIN watched w ON w.showId = e.showId AND w.watchedRank = 1
    WHERE e.available = 1 AND e.completed = 0 AND e.indexNumber IS NOT NULL
      AND (w.id IS NULL OR e.seasonNumber > w.seasonNumber
        OR (e.seasonNumber = w.seasonNumber AND e.lastNumber > w.lastNumber))
  )
`;

export const nextUpQuery = (
  userId: string,
  libraryIds: ReadonlyArray<string>,
  newSinceMs: number,
) => sql`
  ${nextUpCandidates(userId, libraryIds)}
  SELECT ${homeCardColumns},
    CASE WHEN addedAtMs > lastActivity AND addedAtMs >= ${newSinceMs} THEN addedAtMs END AS newAtMs
  FROM candidates
  WHERE nextRank = 1 AND coalesce(pendingResume, 0) = 0
  ORDER BY newAtMs DESC, lastActivity DESC, id DESC LIMIT 24
`;

export const showNextUpQuery = (userId: string, libraryId: string, showId: string) => sql`
  ${nextUpCandidates(userId, [libraryId], showId)}
  SELECT ${homeCardColumns} FROM candidates WHERE nextRank = 1
`;

export const latestEpisodesQuery = (userId: string, libraryId: string) => sql`
  WITH items AS (${homeItems(userId, [libraryId])}),
  eligible AS (SELECT * FROM items
    WHERE kind = 'episode' AND available = 1 AND completed = 0),
  ranked AS (
    SELECT *, row_number() OVER (PARTITION BY coalesce(showId, id) ORDER BY addedAtMs DESC, id DESC) AS latestRank
    FROM eligible
  ),
  newest AS (SELECT * FROM ranked WHERE latestRank = 1 ORDER BY addedAtMs DESC, id DESC LIMIT 16),
  batches AS (
    SELECT n.id, count(*) AS episodeCount, count(DISTINCT coalesce(e.seasonId, e.showId)) AS seasonCount
    FROM newest n JOIN eligible e ON coalesce(e.showId, e.id) = coalesce(n.showId, n.id)
      AND e.addedAtMs >= n.addedAtMs - 86400000
    GROUP BY n.id
  ),
  representatives AS (
    SELECT n.addedAtMs AS latestAdded, n.id AS latestId,
      CASE
        WHEN n.showId IS NULL THEN n.id
        WHEN b.seasonCount > 1 THEN n.showId
        WHEN b.episodeCount > 1 OR (n.seasonId IS NOT NULL AND
          (SELECT count(*) FROM items e WHERE e.parentId = n.seasonId AND e.kind = 'episode') = 1)
        THEN CASE WHEN n.seasonId IS NOT NULL AND
          (SELECT count(*) FROM items s WHERE s.parentId = n.showId AND s.kind = 'season') > 1
          THEN n.seasonId ELSE n.showId END
        ELSE n.id
      END AS itemId
    FROM newest n JOIN batches b ON b.id = n.id
  )
  SELECT ${homeCardColumns} FROM items
  JOIN representatives r ON r.itemId = items.id
  ORDER BY r.latestAdded DESC, r.latestId DESC
`;
