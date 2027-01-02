import { timeToUs } from "./plan";
import { type EditProject, editProjectSchema } from "./project";

/** One stretch of the movie before and after it was built again. Null before: it is new. Null after: it is gone. */
export interface Stretch {
    was: readonly [number, number] | null;
    now: readonly [number, number] | null;
    /** Other words are said in it, so a caption that a person corrected does not fit any more. */
    newWords?: boolean;
}

/** Where a moment of the old movie stands in the new one; null in a stretch that is gone. */
export function movedUs(stretches: readonly Stretch[], us: number, edge: "start" | "end"): number | null {
    const old = stretches.filter((item) => item.was !== null);
    const at =
        edge === "start"
            ? (old.find(({ was }) => was && us >= was[0] && us < was[1]) ?? old.at(-1))
            : (old.find(({ was }) => was && us > was[0] && us <= was[1]) ?? old[0]);

    if (!at?.was || !at.now) {
        return null;
    }

    const [from, to] = at.was;
    const [newFrom, newTo] = at.now;
    const inside = us - from;
    const added = newTo - newFrom - (to - from);
    // Counted from the start of its stretch, and never past its end: what lay at the end of a sentence stays inside it.
    return edge === "end" && us === to
        ? newTo
        : Math.max(
              newFrom,
              Math.min(
                  newTo,
                  added >= 0 ? newFrom + inside : newFrom + Math.round((inside * (newTo - newFrom)) / (to - from))
              )
          );
}

type Timed = { startUs: number; endUs: number };

/**
 * An edit on a movie that was built again. Every change of a person stays and moves with the sentence it belongs to.
 * What stood on a stretch that is gone is left out and named, so nothing vanishes silently.
 */
export function retimeSource(
    edit: EditProject,
    stretches: readonly Stretch[],
    source: EditProject["source"]
): { edit: EditProject; lost: string[] } {
    const lost: string[] = [];
    const starts = (us: number) => movedUs(stretches, us, "start");
    const span = <T extends Timed>(what: string, items: readonly T[] | undefined): T[] | undefined =>
        items?.flatMap((item) => {
            const moved = movedSpan(stretches, item.startUs, item.endUs);

            if (!moved) {
                lost.push(what);
                return [];
            }

            return [{ ...item, startUs: moved[0], endUs: moved[1] }];
        });
    const points = <T extends { atUs: number }>(what: string, items: readonly T[] | undefined): T[] | undefined =>
        items?.flatMap((item) => {
            const at = starts(item.atUs);

            if (at === null) {
                lost.push(what);
                return [];
            }

            return [{ ...item, atUs: at }];
        });
    const tracked = <T extends Timed & { track?: Array<{ atUs: number }> }>(
        what: string,
        items: readonly T[] | undefined
    ) =>
        span(what, items)?.map((item) => {
            const track = item.track && points(`${what} (movement)`, item.track);
            const { track: _track, ...plain } = item;
            return track && track.length > 0 ? { ...item, track } : plain;
        }) as T[] | undefined;

    /** The times of the words of a text. With one of them gone they do not fit the text any more. */
    const spoken = <T extends { words?: Array<{ fromUs: number; toUs: number }> }>(item: T): T => {
        if (!item.words) {
            return item;
        }

        const words = item.words.flatMap(({ fromUs, toUs }) => {
            const [from, to] = [starts(fromUs), movedUs(stretches, toUs, "end")];
            return from === null || to === null || to < from ? [] : [{ fromUs: from, toUs: to }];
        });
        const { words: _words, ...plain } = item;
        return words.length === item.words.length ? { ...item, words } : (plain as T);
    };

    const kept = edit.clips.flatMap((clip) => {
        const [part] = span("a part that plays", [{ ...clip, startUs: clip.fromUs, endUs: clip.toUs }]) ?? [];
        const { id, speed, joinSound } = clip;
        const mark = joinSound ? { joinSound } : {};
        return part ? [{ id, speed, ...mark, fromUs: part.startUs, toUs: part.endUs }] : [];
    });
    const fresh = stretches.flatMap(({ was, now }, index) => {
        const covered = now && kept.some((clip) => clip.fromUs <= now[0] && clip.toUs >= now[1]);
        return was === null && now && !covered ? [{ id: `cnew${index}`, speed: 1, fromUs: now[0], toUs: now[1] }] : [];
    });
    const layout = edit.frame?.layout;
    const { audio } = edit;
    const fixes = Object.entries(edit.transcript?.fixes ?? {}).flatMap(([key, text]) => {
        const us = Number(key) * 1000;
        const home = stretches.find(({ was }) => was && us >= was[0] - 500 && us < was[1]);
        const at = home?.newWords ? null : starts(us);

        if (at === null) {
            lost.push(`the corrected caption "${text}"`);
            return [];
        }

        return [[String(Math.round(at / 1000)), text] as const];
    });

    return {
        lost,
        edit: editProjectSchema.parse({
            ...edit,
            source,
            clips: playedOrder(edit.clips, kept, fresh),
            zooms: tracked("a zoom", edit.zooms),
            redactions: tracked("a hidden part", edit.redactions),
            texts: tracked("a text", edit.texts)?.map(spoken),
            ...(edit.grade
                ? { grade: { ...edit.grade, stretches: tracked("a colour stretch", edit.grade.stretches) } }
                : {}),
            shapes: tracked("a mark", edit.shapes),
            markers: points("a marker", edit.markers),
            ...(edit.lens ? { lens: { ...edit.lens, items: span("a lens", edit.lens.items) } } : {}),
            ...(edit.camera?.hidden
                ? { camera: { ...edit.camera, hidden: span("a hidden camera", edit.camera.hidden) } }
                : {}),
            ...(edit.transcript ? { transcript: { ...edit.transcript, fixes: Object.fromEntries(fixes) } } : {}),
            ...(edit.layers ? { layers: { ...edit.layers, media: tracked("a layer", edit.layers.media) } } : {}),
            ...(edit.frame && layout?.focusTrack
                ? {
                      frame: {
                          ...edit.frame,
                          layout: withPath(layout, points("a point of the camera path", layout.focusTrack)),
                      },
                  }
                : {}),
            audio: {
                ...audio,
                // A line on a card counts from the card, not from the movie.
                voiceovers: audio.voiceovers?.flatMap((item) =>
                    item.card ? [item] : (points("a sound", [item]) ?? [])
                ),
                lanes: audio.lanes?.map((lane) => ({ ...lane, mutedRanges: span("a muted part", lane.mutedRanges) })),
            },
        }),
    };
}

/** A camera path of no point is none: an empty one is not a valid edit. */
function withPath<T extends { focusTrack?: P[] }, P>(layout: T, path: P[] | undefined) {
    const { focusTrack: _track, ...plain } = layout;
    return path && path.length > 0 ? { ...plain, focusTrack: path } : plain;
}

/** Where a span of the old movie stands in the new one, cut to what is left of it; null when nothing is. */
function movedSpan(stretches: readonly Stretch[], startUs: number, endUs: number): [number, number] | null {
    const from = movedUs(stretches, startUs, "start") ?? movedUs(stretches, nextStart(stretches, startUs), "start");
    const to = movedUs(stretches, endUs, "end") ?? movedUs(stretches, previousEnd(stretches, endUs), "end");
    return from === null || to === null || to <= from ? null : [from, to];
}

type Played = { fromUs: number; toUs: number };

/**
 * The clips as they play. An edit that played the movie in its own order plays the new movie in the new one's. An
 * order that a person made stays, and a new stretch comes after what stands before it in the movie.
 */
function playedOrder<T extends Played>(before: readonly Played[], kept: readonly T[], fresh: readonly T[]): T[] {
    if (before.every((clip, index) => index === 0 || before[index - 1].fromUs <= clip.fromUs)) {
        return [...kept, ...fresh].sort((a, b) => a.fromUs - b.fromUs);
    }

    const order = [...kept];

    for (const clip of fresh) {
        const endsBefore = Math.max(...order.map((item) => (item.toUs <= clip.fromUs ? item.toUs : -1)));
        const previous = order.findIndex((item) => item.toUs === endsBefore);
        const next = order.findIndex((item) => item.fromUs >= clip.toUs);
        order.splice(previous >= 0 ? previous + 1 : Math.max(0, next), 0, clip);
    }

    return order;
}

const nextStart = (stretches: readonly Stretch[], us: number) =>
    stretches.find(({ was, now }) => was && now && was[0] >= us)?.was?.[0] ?? us;
const previousEnd = (stretches: readonly Stretch[], us: number) =>
    stretches.findLast(({ was, now }) => was && now && was[1] <= us)?.was?.[1] ?? us;

const START_KEYS: ReadonlySet<string> = new Set([
    "startUs",
    "atUs",
    "fromUs",
    "atSec",
    "fromSec",
    "momentSec",
    "from",
    "at",
    "replayAt",
]);
const END_KEYS: ReadonlySet<string> = new Set(["endUs", "toUs", "toSec", "to"]);
const SPANS = [
    ["startUs", "endUs"],
    ["fromUs", "toUs"],
    ["atSec", "toSec"],
    ["fromSec", "toSec"],
    ["from", "to"],
] as const;
/** "to" is also the second color of a gradient, so only what reads as a time is moved. */
const isTime = (value: unknown): value is number | string =>
    typeof value === "number" || (typeof value === "string" && /^\d+(:\d+)*(\.\d+)?$/.test(value));

/**
 * The same move for everything that proposals.json keeps beside the edit: the items that an accepted proposal wrote
 * with their tracks, its operations (a cut or a faster part has no item, and trace.ts finds it by the time of its
 * operation), its moment, and what a person tuned. Null: it stood on a sentence that is gone.
 */
export function retimeRecord<T>(value: T, stretches: readonly Stretch[]): T | null {
    if (Array.isArray(value)) {
        return value.flatMap((item) => retimeRecord(item, stretches) ?? []) as T;
    }

    if (!value || typeof value !== "object") {
        return value;
    }

    // A sound on a card counts from the card, not from the movie.
    const onCard = "card" in value && value.card !== undefined;
    const next: Record<string, unknown> = {};
    const entries = Object.entries(value);
    const fields = new Map<string, unknown>(entries);
    // The two ends of a span move together, as retimeSource moves an item: the copy and the edit stay the same.
    const spanned = new Map<string, number>();

    for (const [first, last] of onCard ? [] : SPANS) {
        const [from, to] = [fields.get(first), fields.get(last)];

        if (!isTime(from) || !isTime(to)) {
            continue;
        }

        const inUs = first.endsWith("Us");
        const moved = movedSpan(stretches, inUs ? Number(from) : timeToUs(from), inUs ? Number(to) : timeToUs(to));

        if (!moved) {
            return null;
        }

        spanned.set(first, inUs ? moved[0] : moved[0] / 1e6);
        spanned.set(last, inUs ? moved[1] : moved[1] / 1e6);
    }

    for (const [key, item] of entries) {
        const at = spanned.get(key);

        if (at !== undefined) {
            next[key] = at;
            continue;
        }

        const edge = START_KEYS.has(key) ? "start" : END_KEYS.has(key) ? "end" : null;

        if (edge && !onCard && isTime(item)) {
            const inUs = key.endsWith("Us");
            const us = movedUs(stretches, inUs ? Number(item) : timeToUs(item), edge);

            if (us === null) {
                return null;
            }

            next[key] = inUs ? us : us / 1e6;
        } else {
            const moved = retimeRecord(item, stretches);

            if (moved === null && item !== null) {
                return null;
            }

            // As in the edit: with one word gone, the times of the others do not fit the text any more.
            if (key === "words" && Array.isArray(item) && Array.isArray(moved) && moved.length < item.length) {
                continue;
            }

            next[key] = moved;
        }
    }

    return next as T;
}
