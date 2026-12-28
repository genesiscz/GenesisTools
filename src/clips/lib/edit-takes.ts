import { SafeJSON } from "@genesiscz/utils/json";
import { timeToUs } from "@genesiscz/utils/recording-editor/plan";
import { type EditOp, type EditProject, editOpSchema } from "@genesiscz/utils/recording-editor/project";
import { ITEM_KINDS, type ItemKind, type MadeItem, SETTING } from "./made-item";
import type { Proposal } from "./proposals";
import { leavesTrace } from "./trace";
import { withoutHook } from "./variants";

/**
 * What an accepted proposal put into the edit, item by item. With it the tool can take exactly that out again, see
 * that a person changed it in the recorder's own editor, and see which of its takes stands there after an undo.
 */

interface Item {
    id: string;
    fields: Record<string, unknown>;
}

const NEAR_US = 50_000;
const near = (value: unknown, us: number) => typeof value === "number" && Math.abs(value - us) < NEAR_US;

const itemsOf = (list: ReadonlyArray<{ id: string }> | undefined): Item[] =>
    (list ?? []).map((item) => ({ id: item.id, fields: { ...item } }));

/** Each kind of item: where the edit keeps it, which operation takes it out, and which one made it. */
const KINDS: Record<
    ItemKind,
    { read(edit: EditProject): Item[]; remove(id: string): EditOp; madeBy(op: EditOp, item: Item): boolean }
> = {
    text: {
        read: (edit) => itemsOf(edit.texts),
        remove: (id) => ({ op: "untext", id }),
        madeBy: (op, { fields }) =>
            op.op === "text" && fields.text === op.text && near(fields.startUs, timeToUs(op.from)),
    },
    zoom: {
        read: (edit) => itemsOf(edit.zooms),
        remove: (id) => ({ op: "unzoom", id }),
        madeBy: (op, { fields }) =>
            op.op === "zoom" &&
            (fields.target ?? "picture") === (op.target ?? "picture") &&
            near(fields.startUs, timeToUs(op.from)),
    },
    layer: {
        read: (edit) => itemsOf(edit.layers?.media),
        remove: (id) => ({ op: "layerRemove", id }),
        madeBy: (op, { fields }) =>
            op.op === "layerAdd" &&
            fields.source === op.source &&
            (op.name === undefined || fields.name === op.name) &&
            near(fields.startUs ?? 0, op.startUs ?? 0),
    },
    shape: {
        read: (edit) => itemsOf(edit.shapes),
        remove: (id) => ({ op: "unshape", id }),
        madeBy: (op, { fields }) =>
            op.op === "shape" && fields.kind === op.kind && near(fields.startUs, timeToUs(op.from)),
    },
    redaction: {
        read: (edit) => itemsOf(edit.redactions),
        remove: (id) => ({ op: "unredact", id }),
        madeBy: (op, { fields }) =>
            op.op === "redact" && fields.label === op.label && near(fields.startUs, timeToUs(op.from)),
    },
    voiceover: {
        read: (edit) => itemsOf(edit.audio.voiceovers),
        remove: (id) => ({ op: "unvoiceover", id }),
        madeBy: (op, { fields }) =>
            op.op === "voiceover" && fields.file === op.file && near(fields.atUs, timeToUs(op.at ?? 0)),
    },
    mute: {
        // A muted part has its id inside its lane, so both together name it.
        read: (edit) =>
            (edit.audio.lanes ?? []).flatMap((lane) =>
                (lane.mutedRanges ?? []).map((part) => ({ id: `${lane.id}/${part.id}`, fields: { ...part } }))
            ),
        remove: (id) => {
            const at = id.indexOf("/");
            return { op: "audioUnmute", id: id.slice(0, at), part: id.slice(at + 1) };
        },
        madeBy: (op, { id, fields }) =>
            op.op === "audioMute" && id.startsWith(`${op.id}/`) && near(fields.startUs, timeToUs(op.from)),
    },
};

const MAKES_AN_ITEM: ReadonlySet<EditOp["op"]> = new Set([
    ...(["text", "zoom", "layerAdd", "shape", "redact", "voiceover", "audioMute"] as const),
]);

/** What a value of the edit was before an operation changed it, as the operation that brings it back. */
function wasBefore(op: EditOp, { audio }: EditProject): MadeItem[] {
    if (op.op === "music" && op.startMs !== undefined && audio.music) {
        return [{ kind: SETTING, id: "music", item: { op: "music", startMs: audio.music.startMs ?? 0 } }];
    }

    if (op.op === "audioLane") {
        const lane = audio.lanes?.find((item) => item.id === op.id);
        const { file = "", volume = 1, name = "" } = lane ?? {};
        return [{ kind: SETTING, id: op.id, item: { op: "audioLane", id: op.id, file, volume, name } }];
    }

    return [];
}

/** The new items of the edit, given to the proposals whose operations made them. */
export function madeItems(
    proposals: ReadonlyArray<Pick<Proposal, "id" | "ops">>,
    before: EditProject,
    after: EditProject
): Map<string, MadeItem[]> {
    const open = ITEM_KINDS.flatMap((kind) => {
        const known = new Set(KINDS[kind].read(before).map((item) => item.id));
        return KINDS[kind]
            .read(after)
            .filter((item) => !known.has(item.id))
            .map((item) => ({ kind, ...item }));
    });
    return new Map(
        proposals.map((proposal) => {
            const own = proposal.ops.flatMap((op): MadeItem[] => {
                const index = open.findIndex((item) => KINDS[item.kind].madeBy(op, item));

                if (index < 0) {
                    return [];
                }

                const [{ kind, id, fields }] = open.splice(index, 1);
                return [{ kind, id, item: fields }];
            });
            const settings = proposal.ops.flatMap((op) => wasBefore(op, before));
            return [proposal.id, [...own, ...settings]] as const;
        })
    );
}

/**
 * What an open proposal would put into the edit, when all of it stands there and belongs to nobody: its answer was lost
 * between two at once. Null: it is open. Without the items of every accepted proposal nobody can tell.
 */
export function standsUnclaimed(
    proposal: Pick<Proposal, "ops">,
    accepted: readonly Proposal[],
    made: Readonly<Record<string, MadeItem[]>>,
    edit: EditProject
): MadeItem[] | null {
    if (accepted.some((item) => item.ops.length > 0 && !made[item.id])) {
        return null;
    }

    const claimed = new Set(accepted.flatMap((item) => (made[item.id] ?? []).map(({ kind, id }) => `${kind} ${id}`)));
    const free = ITEM_KINDS.flatMap((kind) =>
        KINDS[kind].read(edit).flatMap((item) => (claimed.has(`${kind} ${item.id}`) ? [] : [{ kind, ...item }]))
    );
    const own = proposal.ops
        .filter((op) => MAKES_AN_ITEM.has(op.op))
        .map((op) => {
            const index = free.findIndex((item) => KINDS[item.kind].madeBy(op, item));
            return index < 0 ? null : free.splice(index, 1)[0];
        });
    const found = own.flatMap((item) => (item ? [{ kind: item.kind, id: item.id, item: item.fields }] : []));
    return found.length > 0 && found.length === own.length ? found : null;
}

/** Which lane an item stands in is the editor's own order and no change of the item. */
const NOT_THE_ITEM: ReadonlySet<string> = new Set(["id", "lane"]);

/** What the editor writes out although nobody chose it. Any other field that only one of the two has was changed. */
const WRITTEN_BY_DEFAULT: Readonly<Record<string, unknown>> = {
    ms: 600,
    align: "center",
    width: 0.8,
    opacity: 1,
    hidden: false,
    videoStartMs: 0,
    videoSound: false,
    loop: false,
    follow: false,
};

const isPlain = (value: unknown): boolean =>
    value === undefined ||
    value === null ||
    (typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(isDefault));

const isDefault = ([key, value]: [string, unknown]): boolean =>
    isPlain(value) || (key in WRITTEN_BY_DEFAULT && WRITTEN_BY_DEFAULT[key] === value);

/** Whether two values of an item say the same, whether or not a default is written out. */
function same(a: unknown, b: unknown): boolean {
    if (a === undefined || b === undefined || a === null || b === null) {
        return isPlain(a) && isPlain(b);
    }

    if (typeof a === "number" && typeof b === "number") {
        return Math.abs(a - b) < 0.0015;
    }

    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((value, index) => same(value, b[index]));
    }

    if (typeof a === "object" && typeof b === "object") {
        const one = new Map(Object.entries(a));
        const other = new Map(Object.entries(b));
        return [...new Set([...one.keys(), ...other.keys()])].every((key) => {
            const [left, right] = [one.get(key), other.get(key)];

            if (NOT_THE_ITEM.has(key)) {
                return true;
            }

            return left === undefined || right === undefined ? isDefault([key, left ?? right]) : same(left, right);
        });
    }

    return a === b;
}

export type TakeState = "whole" | "changed" | "gone";

interface Placed {
    proposal: Pick<Proposal, "ops">;
    items: readonly MadeItem[];
}

function standing(items: readonly MadeItem[], edit: EditProject) {
    return items.flatMap((made) => {
        const { kind, id } = made;
        return kind === SETTING ? [] : [{ made, kind, now: KINDS[kind].read(edit).find((item) => item.id === id) }];
    });
}

/** Whether the edit still holds what was written. Without items (a cut, a frame) only the operations can tell. */
export function takeState({ proposal, items }: Placed, edit: EditProject): TakeState {
    const found = standing(items, edit);

    if (found.length === 0) {
        return proposal.ops.length > 0 && leavesTrace(proposal.ops, edit) ? "whole" : "gone";
    }

    if (found.every(({ now }) => now === undefined)) {
        return "gone";
    }

    return found.every(({ made, now }) => now && same(made.item, now.fields)) ? "whole" : "changed";
}

/** The operations that take a proposal out of the edit again. */
export function removeOps(proposal: Proposal, items: readonly MadeItem[] | undefined, edit: EditProject): EditOp[] {
    // An edit from before the items were remembered: the operations say what to look for.
    if (!items) {
        return withoutHook(proposal, edit);
    }

    const byId = standing(items, edit).flatMap(({ made, kind, now }) => (now ? [KINDS[kind].remove(made.id)] : []));
    const settings = items.flatMap(({ kind, item }) => (kind === SETTING ? [editOpSchema.parse(item)] : []));
    return [...byId, ...settings, ...proposal.ops.flatMap((op) => settingBack(op))];
}

/** A setting that an effect switched on, off again. What plays goes back in clock.ts. */
function settingBack(op: EditOp): EditOp[] {
    switch (op.op) {
        case "introCard":
            return [{ op: "introCard", enabled: false }];
        case "progress":
            return op.show ? [{ op: "progress", show: false }] : [];
        case "captions":
            return op.show === false ? [{ op: "captions", show: true }] : [];
        case "frame":
            // The next layout says its own shape. What only this one moved would stay in it.
            return op.layout
                ? [{ op: "frame", layout: { align: "center", scale: 1, focus: { x: 0.5, y: 0.5 }, focusTrack: [] } }]
                : [];
        default:
            return [];
    }
}

/** Whether two proposals would write the same into the edit. */
export const sameOps = (a: Pick<Proposal, "ops">, b: Pick<Proposal, "ops">) =>
    SafeJSON.stringify(a.ops) === SafeJSON.stringify(b.ops);
