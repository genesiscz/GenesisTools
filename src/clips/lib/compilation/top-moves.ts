import { type EditProject, editProjectSchema } from "@genesiscz/utils/recording-editor/project";
import { retimeSource, type Stretch } from "@genesiscz/utils/recording-editor/retime-source";
import type { Place } from "./top-items";
import type { BuiltPart } from "./types";

/**
 * The way from the joined movie of the last build to the one of this build. The work of a person on the whole belongs to
 * a picture of a clip: it goes with its clip to the clip's new place, and inside the clip it stays on the same picture
 * when the clip was cut or trimmed in another way since.
 */

export const toUs = (sec: number): number => Math.round(sec * 1e6);
export const placeOf = ({ fromSec, toSec }: Pick<BuiltPart, "fromSec" | "toSec">): Place => ({
    fromUs: toUs(fromSec),
    toUs: toUs(toSec),
});

/** A stretch of the clip's movie, and where it starts in the joined one. */
interface Played {
    from: number;
    to: number;
    speed: number;
    at: number;
}

function playsOf(part: BuiltPart): Played[] {
    let at = toUs(part.fromSec);
    return part.plays.map(({ fromSec, toSec, speed }) => {
        const played = { from: toUs(fromSec), to: toUs(toSec), speed, at };
        at += (played.to - played.from) / speed;
        return played;
    });
}

/** The stretches of one clip that both builds play, the ones that are gone and the ones that are new. */
function stretchesOfPart(before: BuiltPart, now: BuiltPart): Stretch[] {
    const [was, is] = [placeOf(before), placeOf(now)];

    if (before.plays.length === 0 || now.plays.length === 0) {
        return [{ was: [was.fromUs, was.toUs], now: [is.fromUs, is.toUs] }];
    }

    // A part is a whole number of frames, so it ends a little after or before the sum of what it plays.
    const inside =
        ({ fromUs, toUs: end }: Place) =>
        (played: Played, us: number) =>
            Math.min(end, Math.max(fromUs, Math.round(played.at + (us - played.from) / played.speed)));
    const [atBefore, atNow] = [inside(was), inside(is)];
    const found: Stretch[] = [];
    const add = (old: [number, number] | null, next: [number, number] | null) => {
        if ((old && old[1] <= old[0]) || (next && next[1] <= next[0])) {
            return;
        }

        found.push({ was: old, now: next });
    };
    let left = playsOf(now);
    const fresh = (played: Played, from: number, to: number) => add(null, [atNow(played, from), atNow(played, to)]);

    for (const old of playsOf(before)) {
        let from = old.from;

        while (from < old.to) {
            const index = left.findIndex((item) => item.to > from && item.from < old.to);

            if (index < 0) {
                add([atBefore(old, from), atBefore(old, old.to)], null);
                break;
            }

            for (const item of left.slice(0, index)) {
                fresh(item, item.from, item.to);
            }

            const [next, ...rest] = left.slice(index);

            if (next.from > from) {
                add([atBefore(old, from), atBefore(old, next.from)], null);
                from = next.from;
            } else {
                fresh(next, next.from, from);
            }

            const to = Math.min(old.to, next.to);
            add([atBefore(old, from), atBefore(old, to)], [atNow(next, from), atNow(next, to)]);
            const more = { ...next, from: to, at: next.at + (to - next.from) / next.speed };
            left = next.to > to ? [more, ...rest] : rest;
            from = to;
        }
    }

    for (const item of left) {
        fresh(item, item.from, item.to);
    }

    return found;
}

/** Every stretch of both movies, in the order of the old one. */
export function stretchesOf(before: readonly BuiltPart[], now: readonly BuiltPart[]): Stretch[] {
    const known = new Set(before.map(({ entry }) => entry));
    const kept = before.flatMap((part): Stretch[] => {
        const next = now.find(({ entry }) => entry === part.entry);
        const { fromUs, toUs: end } = placeOf(part);
        return next ? stretchesOfPart(part, next) : [{ was: [fromUs, end], now: null }];
    });
    const added = now
        .filter(({ entry }) => !known.has(entry))
        .map((part): Stretch => ({ was: null, now: [placeOf(part).fromUs, placeOf(part).toUs] }));
    return [...kept.filter(({ was }) => was !== null), ...kept.filter(({ was }) => was === null), ...added];
}

/**
 * Up to where something may reach that starts in each part. Two clips that do not follow each other any more have no
 * common time, so an element over both ends with the first one.
 */
function reachOf(before: readonly BuiltPart[], now: readonly BuiltPart[]): Array<Place & { reachUs: number }> {
    const rows: Array<Place & { run: number }> = [];
    let run = 0;
    let last: number | null = null;

    for (const part of before) {
        const index = now.findIndex(({ entry }) => entry === part.entry);

        if (index >= 0) {
            run += last !== null && index !== last + 1 ? 1 : 0;
            last = index;
        }

        rows.push({ ...placeOf(part), run });
    }

    return rows.map(({ run: own, ...place }) => ({
        ...place,
        reachUs: Math.max(...rows.filter((row) => row.run === own).map((row) => row.toUs)),
    }));
}

interface Span extends Record<string, unknown> {
    startUs: number;
    endUs: number;
}

const isSpan = (value: unknown): value is Span =>
    typeof value === "object" &&
    value !== null &&
    "startUs" in value &&
    "endUs" in value &&
    typeof value.startUs === "number" &&
    typeof value.endUs === "number";

/** Every timed element of an edit, wherever it lies, through one function that can change it or leave it out. */
function mapSpans(value: unknown, change: (span: Span, list: string) => Span | null, list = ""): unknown {
    if (Array.isArray(value)) {
        return value.flatMap((item) => {
            if (!isSpan(item)) {
                return [mapSpans(item, change, list)];
            }

            const next = change(item, list);
            return next ? [next] : [];
        });
    }

    if (typeof value !== "object" || value === null) {
        return value;
    }

    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapSpans(item, change, key)]));
}

const LISTS: Readonly<Record<string, string>> = {
    zooms: "the zoom",
    shapes: "the mark",
    redactions: "the hidden part",
    media: "the layer",
    items: "the lens",
    hidden: "the hidden camera",
    mutedRanges: "the muted part",
};

/** As a person would name it: the text “Look here”, or the zoom at 12.3 s. */
function nameSpan(span: Span, list: string): string {
    return typeof span.text === "string"
        ? `the text “${span.text.replace(/\s+/gu, " ")}”`
        : `${LISTS[list] ?? "something"} at ${(span.startUs / 1e6).toFixed(1)} s`;
}

export interface Moved {
    edit: EditProject;
    /** What stood on a picture that is not in the video any more. */
    lost: string[];
    /** What reached over two clips that do not follow each other any more. */
    touched: string[];
}

/** The work of a person on the old movie, on the new one. Nothing goes without being named. */
export function moveWork({
    edit,
    before,
    now,
    source,
}: {
    edit: EditProject;
    before: readonly BuiltPart[];
    now: readonly BuiltPart[];
    source: EditProject["source"];
}): Moved {
    const stretches = stretchesOf(before, now);
    const reach = reachOf(before, now);
    const lost: string[] = [];
    const touched: string[] = [];
    const stays = ({ startUs, endUs }: Span) =>
        stretches.some(({ was, now: next }) => was && next && was[0] < endUs && was[1] > startUs);
    const own = mapSpans(edit, (span, list) => {
        const home = reach.find(({ fromUs, toUs: end }) => span.startUs >= fromUs && span.startUs < end);
        const next = home && span.endUs > home.reachUs ? { ...span, endUs: home.reachUs } : span;

        if (!stays(next)) {
            lost.push(nameSpan(span, list));
            return null;
        }

        if (next !== span) {
            touched.push(nameSpan(span, list));
        }

        return next;
    });
    const moved = retimeSource(editProjectSchema.parse(own), stretches, source);
    return { edit: moved.edit, lost: [...lost, ...moved.lost], touched };
}
