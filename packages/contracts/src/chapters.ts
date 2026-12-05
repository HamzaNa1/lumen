import type { MediaChapter } from "./models.ts";

/** How far into a chapter Previous restarts it instead of going to the one before. */
const chapterRestartSeconds = 3;
/** A player reports a position near, not at, where it was sent, so a chapter start is a little early. */
const chapterStartToleranceSeconds = 1;

/** Where the chapter after `position` starts, or null in the last one. */
export const nextChapterStart = (
  chapters: ReadonlyArray<MediaChapter>,
  position: number,
): number | null =>
  chapters.find((chapter) => chapter.startSeconds > position + chapterStartToleranceSeconds)
    ?.startSeconds ?? null;

/**
 * Where the chapter at `position` starts, once it has played a moment; otherwise where the one
 * before it starts. Null at the start of the first chapter and before it.
 */
export const previousChapterStart = (
  chapters: ReadonlyArray<MediaChapter>,
  position: number,
): number | null => {
  const current = chapters.findLastIndex(
    (chapter) => chapter.startSeconds <= position + chapterStartToleranceSeconds,
  );
  const chapter = chapters[current];
  if (chapter === undefined) return null;
  if (position - chapter.startSeconds >= chapterRestartSeconds) return chapter.startSeconds;
  return chapters[current - 1]?.startSeconds ?? null;
};
