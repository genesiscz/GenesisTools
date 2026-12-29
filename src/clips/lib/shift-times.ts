import { SafeJSON } from "@genesiscz/utils/json";
import type { ProposalsFile } from "./proposals";

/**
 * Moves everything that is written down about a clip when its movie begins earlier or later. A time is known by its name,
 * the same in every file of a clip, so a new effect or a new fact needs no line here.
 */

/** Seconds of the clip's movie. Lengths (`durationSec`, `holdSec`) and times of the chat before the clip stay. */
const SECONDS: ReadonlySet<string> = new Set(["atSec", "fromSec", "toSec", "peakSec", "momentSec"]);
const MICROS: ReadonlySet<string> = new Set(["atUs", "fromUs", "toUs", "startUs", "endUs"]);
/** The times of an operation of `tools recorder apply` carry no unit in their names. */
const OF_AN_OP: ReadonlySet<string> = new Set(["from", "to", "at", "replayAt"]);
/** Beside these the same names mean another clock: where a part stood in the whole song, or the order of a lane. */
const OTHER_CLOCK: ReadonlySet<string> = new Set(["inWhole"]);
const NOT_A_TIME: ReadonlySet<string> = new Set(["moveLane", "moveToLane"]);

export interface Shift {
    /** Added to every time. */
    bySec: number;
    /** How long the movie was, and how long it is now. */
    beforeSec: number;
    afterSec: number;
}

/** A cut of a scene falls on a frame, so an end is an end within this. */
const NEAR_SEC = 0.06;
const tidy = (value: number) => Math.round(Math.max(0, value) * 1000) / 1000;
const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

/** A part of the movie that the layout shows, in an edit or in an operation. */
const isLayoutLayer = (item: Record<string, unknown>) =>
    item.source === "movie" && typeof item.startUs === "number" && typeof item.endUs === "number";

/** From the first moment on, or until the last one: that end moves with the end of the movie and leaves no hole. */
function stretched(
    item: Record<string, unknown>,
    { beforeSec, afterSec }: Shift,
    { from, to, scale }: { from: string; to: string; scale: number }
): Record<string, unknown> {
    return {
        ...(Number(item[from]) / scale <= NEAR_SEC ? { [from]: 0 } : {}),
        ...(Number(item[to]) / scale >= beforeSec - NEAR_SEC
            ? { [to]: scale === 1 ? tidy(afterSec) : Math.round(afterSec * scale) }
            : {}),
    };
}

function shifted(value: unknown, shift: Shift, isOp: boolean): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => shifted(item, shift, isOp));
    }

    if (!isRecord(value)) {
        return value;
    }

    const own = typeof value.op === "string" ? !NOT_A_TIME.has(value.op) : isOp;
    const moved = Object.fromEntries(
        Object.entries(value).map(([key, item]) => {
            if (OTHER_CLOCK.has(key)) {
                return [key, item];
            }

            if (typeof item === "number" && MICROS.has(key)) {
                return [key, Math.max(0, Math.round(item + shift.bySec * 1e6))];
            }

            if (typeof item === "number" && (SECONDS.has(key) || (own && OF_AN_OP.has(key)))) {
                return [key, tidy(item + shift.bySec)];
            }

            return [key, shifted(item, shift, own)];
        })
    );

    if (isLayoutLayer(value)) {
        return { ...moved, ...stretched(value, shift, { from: "startUs", to: "endUs", scale: 1e6 }) };
    }

    return value.kind === "webcam-box"
        ? { ...moved, ...stretched(value, shift, { from: "fromSec", to: "toSec", scale: 1 }) }
        : moved;
}

/** Every time inside a saved file of the clip, moved. */
export function shiftTimes<T>(value: T, shift: Shift): T {
    // The walk keeps every key and every kind of value, which the type cannot say.
    return shifted(value, shift, false) as T;
}

type Listed = ProposalsFile["proposals"][number];
const momentOf = ({ atSec, momentSec }: Pick<Listed, "atSec" | "momentSec">) => momentSec ?? atSec;

/** Whether a proposal belongs to the whole clip and not to a moment of it: a layout, the captions. */
const isOfTheClip = (item: Listed, { beforeSec }: Shift) =>
    momentOf(item) <= NEAR_SEC &&
    (item.toSec >= beforeSec - NEAR_SEC ||
        item.ops.some((op) => op.op === "layerAdd" && op.source === "movie" && op.startUs === 0));

/** The id of a proposal ends in the tenths of its moment, so a moved moment has another id. */
export function shiftedId(item: Listed, shift: Shift): string {
    const named = (sec: number) => `${item.effect}-${Math.round(tidy(sec) * 10)}`;
    return !isOfTheClip(item, shift) && item.id === named(momentOf(item))
        ? named(momentOf(item) + shift.bySec)
        : item.id;
}

/** The proposals of the clip. What belongs to the whole clip still does, from its new first second to its new last. */
export function shiftList(list: ProposalsFile, shift: Shift): ProposalsFile {
    const whole = list.proposals.filter((item) => isOfTheClip(item, shift));
    const moved = shiftTimes(list, shift);
    return {
        ...moved,
        proposals: moved.proposals.map((item, index) => {
            const before = list.proposals[index];
            return whole.includes(before)
                ? {
                      ...item,
                      atSec: 0,
                      ...(before.momentSec === undefined ? {} : { momentSec: before.momentSec }),
                      ...(before.toSec >= shift.beforeSec - NEAR_SEC ? { toSec: tidy(shift.afterSec) } : {}),
                  }
                : item;
        }),
        ...(moved.tuned && list.tuned
            ? {
                  tuned: moved.tuned.map((entry, index) => {
                      const { effect, momentSec } = list.tuned?.[index] ?? entry;
                      const isWhole = whole.some(
                          (item) => item.effect === effect && Math.abs(momentOf(item) - momentSec) < 0.1
                      );
                      return isWhole ? { ...entry, momentSec } : entry;
                  }),
              }
            : {}),
    };
}

/** A file with other names in it: wherever one stands, as a value or as a key. */
export function withNames<T>(value: T, names: ReadonlyMap<string, string>): T {
    const moved = [...names].filter(([from, to]) => from !== to);

    if (moved.length === 0) {
        return value;
    }

    const next = new Map(moved.map(([from, to]) => [SafeJSON.stringify(from), SafeJSON.stringify(to)]));
    const text = SafeJSON.stringify(value, { strict: true }).replace(
        /"(?:[^"\\]|\\.)*"/gu,
        (word) => next.get(word) ?? word
    );
    // Only strings changed, so it is still the same kind of file.
    return SafeJSON.parse(text, { strict: true }) as T;
}
