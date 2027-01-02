import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";
import { hookNote, isNoteLook } from "./hook";
import { type ItemKey, keyWords, movementOf } from "./item-keys";
import { valuesOf } from "./item-make";
import { type EditItem, setOps, type Values } from "./items";
import type { Proposal } from "./proposals";

/**
 * "Copy its look": how an element is drawn, how large it is and how it moves goes to others of its kind, in this clip and
 * in other ones. Never its words, its place or its time.
 */

/** What an element is for a person: a hook and a note are texts, and the look of one is wrong on the other. */
export type LookRole = EditItem["kind"] | "hook" | "note";

export function roleOf(item: EditItem, edit: EditProject, proposals: readonly Proposal[]): LookRole {
    if (item.kind !== "text") {
        return item.kind;
    }

    if (hookNote(edit, proposals)?.id === item.id) {
        return "hook";
    }

    return isNoteLook(edit, edit.texts?.find(({ id }) => id === item.id)?.look) ? "note" : "text";
}

const ROLE_WORDS: Partial<Record<LookRole, string>> = { redaction: "hidden part", shape: "mark", layer: "picture" };
export const roleWord = (role: LookRole): string => ROLE_WORDS[role] ?? role;

/** A key of the first element, counted from its start and from its first place. */
interface Step extends Omit<ItemKey, "at" | "x" | "y"> {
    afterSec: number;
    right: number;
    down: number;
}

export interface Look {
    kind: EditItem["kind"];
    values: Values;
    steps: Step[];
}

/** "none" takes a field away where the first element has none. */
const LOOK_OF: Partial<Record<EditItem["kind"], (values: Values) => Values>> = {
    text: ({ look = "none", color = "none", style, animate, size, opacity = 1, turn = 0 }) => ({
        look,
        color,
        size,
        opacity,
        turn,
        ...(look === "none" && style !== undefined ? { style } : {}),
        ...(animate === undefined ? {} : { animate }),
    }),
    layer: ({ width, opacity, turn = 0, shape = null, corner = 0, shadow = 0, soft = 0 }) => ({
        width,
        opacity,
        turn,
        shape,
        corner,
        shadow,
        soft,
    }),
    zoom: ({ scale, easeInMs, easeOutMs }) => ({ scale, easeInMs, easeOutMs }),
    redaction: ({ style }) => ({ style }),
    shape: ({ color, width, appear }) => ({ color, width, ...(appear === undefined ? {} : { appear }) }),
};

/** `elsewhere`: for another clip, which can call another look by the same name. */
export function lookOf(edit: EditProject, item: EditItem, elsewhere = false): Look {
    const of = LOOK_OF[item.kind];

    if (!of) {
        throw new Error(`A ${item.kind} has no look that others could take`);
    }

    const values = of(valuesOf(edit, item));
    const own = elsewhere && typeof values.look === "string" ? edit.looks?.[values.look] : undefined;
    // What follows something in the movie would follow nothing in another place.
    const follows = edit.layers?.media.some(({ id, source }) => id === item.id && source === "movie");
    const keys = follows ? [] : (movementOf(edit, item.id)?.keys ?? []);
    const steps = keys.map(({ at, x, y, ...rest }) => ({
        ...rest,
        afterSec: at - item.fromSec,
        right: x - keys[0].x,
        down: y - keys[0].y,
    }));
    return { kind: item.kind, values: own ? { ...values, look: own } : values, steps };
}

const share = (value: number) => Math.min(1, Math.max(0, value));

/** The movement at the place and in the time of another element. A shorter one gets all of it, only faster. */
function trackFor({ kind, steps }: Look, to: EditItem, edit: EditProject): Values {
    const moving = movementOf(edit, to.id);
    const own = moving?.own;

    if (!own || (kind !== "text" && kind !== "layer" && kind !== "zoom")) {
        return {};
    }

    // A first one that stands still stops the other too. A layer and a zoom lose their keys with a new width or
    // strength; a text keeps them unless the operation says so.
    if (steps.length === 0) {
        return kind === "text" && moving.keys.length > 0 ? { track: "none" } : {};
    }

    const lasts = to.toSec - to.fromSec;
    const pace = Math.min(1, lasts / Math.max(lasts, steps.at(-1)?.afterSec ?? 0));
    const track = steps.map(({ afterSec, right, down, ...key }) => {
        const words = keyWords(kind, { ...key, x: share(own.x + right), y: share(own.y + down) });
        const at = Math.max(0, to.fromSec + afterSec * pace);
        return kind === "layer" ? { atUs: Math.round(at * 1e6), ...words } : { at, ...words };
    });
    return track.length > 0 ? { track } : {};
}

/** The operations that give one element the look. Its place and its time stay. */
export function lookOps(look: Look, to: EditItem, edit: EditProject): EditOp[] {
    return setOps(to, { ...look.values, ...trackFor(look, to, edit) }, edit);
}
