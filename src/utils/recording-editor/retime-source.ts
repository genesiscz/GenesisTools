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
            const from = starts(item.startUs) ?? starts(nextStart(stretches, item.startUs));
            const to =
                movedUs(stretches, item.endUs, "end") ?? movedUs(stretches, previousEnd(stretches, item.endUs), "end");

            if (from === null || to === null || to <= from) {
                lost.push(what);
                return [];
            }

            return [{ ...item, startUs: from, endUs: to }];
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
        return part ? [{ id: clip.id, speed: clip.speed, fromUs: part.startUs, toUs: part.endUs }] : [];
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
            clips: [...kept, ...fresh].sort((a, b) => a.fromUs - b.fromUs),
            zooms: span("a zoom", edit.zooms),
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
                          layout: { ...layout, focusTrack: points("a point of the camera path", layout.focusTrack) },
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

    for (const [key, item] of Object.entries(value)) {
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

            next[key] = moved;
        }
    }

    return next as T;
}
