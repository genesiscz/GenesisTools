import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { projectPathFor, readProject } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import type { Clip } from "./clip";
import type { ClipCard } from "./clip-card";
import { exportsOf, lastChangeOf } from "./clip-exports";
import { drawnBy } from "./drawn-by";
import { fileMemory } from "./file-memory";
import { readJsonFile, writeJsonFile } from "./json-file";
import { clipDir } from "./paths";
import { readDraft } from "./prepare/state";
import { type PreviewPlan, type PreviewSpan, savedSpansOf, spansOf } from "./preview";

/**
 * The movie of a clip as it would be posted: cut, upright, with its captions and its hook. The pages play this one, and the
 * times on the card (its length, its sound, its laughs) are the times of this one.
 */
export interface StageMovie {
    path: string;
    /** Nothing was changed in the clip since it was drawn. */
    isNow: boolean;
    /** Which part of the clip's own movie plays when. Null: this is an older movie and nobody saved its cuts. */
    spans: PreviewSpan[] | null;
}

const MOST_CLIPS = 700;
const cutOf = fileMemory<PreviewSpan[]>(MOST_CLIPS);
const shownSchema = z.object({
    version: z.literal(1),
    movie: z.string(),
    /** The last change of the clip that it shows: its edit, or its movie, which can be loaded again. */
    changedAt: z.number(),
    drawnBy: z.string(),
});
const shownPath = (clipId: string) => join(clipDir(clipId), "previews", "shown.json");
const changedAt = (path: string) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;

/** Remembers that this file shows the whole clip as it is now. */
export function noteStageMovie(
    clip: Pick<Clip, "id" | "movie">,
    { movie }: Pick<PreviewPlan, "movie">,
    /** The last change of the clip that this file shows, taken before it was rendered. */
    changedAt = lastChangeOf(clip)
): void {
    writeJsonFile(shownPath(clip.id), shownSchema, {
        ...{ version: 1 as const, movie, changedAt, drawnBy: drawnBy() },
    });
}

/** What plays of the clip's own movie, as its edit is now. */
export function spansNow({ movie, durationSec }: Pick<Clip, "movie" | "durationSec">): PreviewSpan[] {
    const path = projectPathFor(movie);
    return cutOf(path, () => spansOf(readProject(path))) ?? [{ atSec: 0, fromSec: 0, toSec: durationSec, speed: 1 }];
}

/** The newest finished movie of a clip. One that is older than the last change is better than the raw piece. */
export function stageMovie(clip: Pick<Clip, "id" | "movie" | "durationSec">): StageMovie | null {
    const lastChange = lastChangeOf(clip);
    const shown = readJsonFile(shownPath(clip.id), shownSchema);
    const isShown = shown && shown.changedAt === lastChange && shown.drawnBy === drawnBy() && existsSync(shown.movie);

    if (isShown) {
        return { path: shown.movie, isNow: true, spans: spansNow(clip) };
    }

    // The preview that showed the whole clip before its last change knows its cuts. An old export often does not.
    const [newest] = [shown?.movie, readDraft(clip.id)?.preview, ...exportsOf(clip.id).slice(0, 1)]
        .flatMap((path) => (path && existsSync(path) ? [{ path, at: changedAt(path) }] : []))
        .sort((a, b) => b.at - a.at);
    if (!newest) {
        return null;
    }

    // What another version of the app drew is an older movie, also when nothing was changed since.
    const isNow = newest.at >= lastChange && newest.path !== shown?.movie;
    // The edit of today says nothing about a movie that was rendered before its last change.
    return { path: newest.path, isNow, spans: isNow ? spansNow(clip) : savedSpansOf(newest.path) };
}

export const playedSec = (spans: readonly PreviewSpan[]): number =>
    spans.reduce((sum, { fromSec, toSec, speed }) => sum + (toSec - fromSec) / speed, 0);

/** Where a stretch of the clip's own movie plays. A part that was cut away plays nowhere, and a replay plays twice. */
export const playedAt = (
    spans: readonly PreviewSpan[],
    { fromSec, toSec }: { fromSec: number; toSec: number }
): Array<{ fromSec: number; toSec: number }> =>
    spans.flatMap((span) => {
        const from = Math.max(fromSec, span.fromSec);
        const to = Math.min(toSec, span.toSec);
        const at = (sec: number) => span.atSec + (sec - span.fromSec) / span.speed;
        return to > from ? [{ fromSec: at(from), toSec: at(to) }] : [];
    });

/** Where one second of the clip's own movie plays first; null when it was cut away. */
export function secondIn(spans: readonly PreviewSpan[], sec: number): number | null {
    const span = spans.find(({ fromSec, toSec }) => sec >= fromSec && sec <= toSec);
    return span ? span.atSec + (sec - span.fromSec) / span.speed : null;
}

type Mark = NonNullable<ClipCard["marks"]>[number];
/** Less than this of a laugh is no laugh. */
const LEAST_SEC = 0.4;

/** The laughs and the shouts at the seconds where they are heard in the finished clip, in their order. */
export const playedMarks = (
    spans: readonly PreviewSpan[],
    marks: readonly Mark[],
    say: (mark: Pick<Mark, "reason" | "fromSec" | "toSec">) => string
): Mark[] =>
    marks
        .flatMap(({ reason, ...stretch }) => playedAt(spans, stretch).map((part) => ({ reason, ...part })))
        .filter(({ fromSec, toSec }) => toSec - fromSec >= LEAST_SEC)
        .sort((a, b) => a.fromSec - b.fromSec)
        .map((part) => ({ ...part, say: say(part) }));

/** The levels of what plays, in the order in which it plays. */
export const playedLevels = (spans: readonly PreviewSpan[], db: readonly number[], stepSec: number): number[] =>
    spans.flatMap(({ fromSec, toSec, speed }) => {
        const levels = db.slice(Math.floor(fromSec / stepSec), Math.ceil(toSec / stepSec));
        const count = Math.max(1, Math.round(levels.length / speed));
        return Array.from({ length: levels.length === 0 ? 0 : count }, (_, step) => {
            return levels[Math.min(levels.length - 1, Math.floor(step * speed))];
        });
    });
