import { formatTimecode } from "@genesiscz/utils/format";

/** The rule of YouTube: the first at 0:00, at least three, and each at least ten seconds long. */
const LEAST_CHAPTERS = 3;
const SHORTEST_SEC = 10;

/** One entry of a compilation on the clock of the finished file. */
export interface ChapterPart {
    entry: string;
    title: string;
    fromSec: number;
    toSec: number;
}

export interface Chapter {
    /** The entry that it is named after. */
    entry: string;
    atSec: number;
    title: string;
}

export interface Chapters {
    chapters: Chapter[];
    /** The lines for the text of a post; empty without chapters. */
    text: string;
    /** Why there are none, or null. */
    why: string | null;
}

/** The site reads whole seconds, so the lengths are compared as it will read them. */
const shown = (sec: number) => Math.round(sec);
const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();

/** The chapters of a finished video. An entry that is too short for one belongs to the chapter before it. */
export function chaptersOf(parts: readonly ChapterPart[]): Chapters {
    const chapters: Chapter[] = [];

    for (const { entry, title, fromSec, toSec } of parts) {
        const last = chapters.at(-1);

        if (!last) {
            // An intro card belongs to the first chapter, because there is none before 0:00.
            chapters.push({ entry, atSec: 0, title: oneLine(title) });
        } else if (
            shown(fromSec) - shown(last.atSec) >= SHORTEST_SEC &&
            shown(toSec) - shown(fromSec) >= SHORTEST_SEC
        ) {
            chapters.push({ entry, atSec: fromSec, title: oneLine(title) });
        }
    }

    if (chapters.length < LEAST_CHAPTERS) {
        const has = chapters.length === 1 ? "is only one" : `are only ${chapters.length}`;
        const why =
            parts.length < LEAST_CHAPTERS
                ? `YouTube takes chapters from ${LEAST_CHAPTERS} on, and this video has ${parts.length === 1 ? "one clip" : `${parts.length} clips`}.`
                : `YouTube takes chapters from ${LEAST_CHAPTERS} on, each ${SHORTEST_SEC} s or longer, and here ${has}.`;
        return { chapters: [], text: "", why };
    }

    const text = chapters
        .map(({ atSec, title }) => `${formatTimecode(shown(atSec), { hours: "auto" })} ${title}`)
        .join("\n");
    return { chapters, text, why: null };
}
