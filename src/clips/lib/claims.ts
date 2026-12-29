import { SafeJSON } from "@genesiscz/utils/json";
import { timeToUs } from "@genesiscz/utils/recording-editor/plan";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { takeSeconds } from "./audience/voice-takes";
import type { Box } from "./facts";
import { CAPTION_EFFECTS } from "./look";
import { type Looks, looksOf, overlap, textBox } from "./place-text";
import type { Proposal } from "./proposals";
import { LAYER_NAMES } from "./scenes/layouts";
import { soundSeconds } from "./sounds";

/**
 * What one operation takes for itself. Two operations fight when they take the same thing at the same time, except
 * when both ask for the same value (two layouts that both want 9:16).
 */
interface Claim {
    what: string;
    fromSec: number;
    toSec: number;
    value?: string;
    /** For a text: the part of the picture it covers. */
    box?: Box;
}

/**
 * The layers of a stacked layout. They stay for a whole scene, and a part of the movie that shows for a moment (a card,
 * a look to the side) stands on them. Two of one group fight.
 */
export const LAYOUT_LAYERS: ReadonlySet<string> = new Set(Object.values(LAYER_NAMES));

/** The part of the picture that a small card covers; its height is not known here, so it counts as a band. */
function cardBox({ x = 0.5, y = 0.5, width = 0.35 }: { x?: number; y?: number; width?: number }): Box | undefined {
    return width < 1 ? { x: x - width / 2, y: y - 0.1, width, height: 0.2 } : undefined;
}

const ALWAYS = { fromSec: 0, toSec: Number.POSITIVE_INFINITY };
const toSec = (time: Parameters<typeof timeToUs>[0]) => timeToUs(time) / 1e6;

function claimsOf(op: EditOp, looks: Looks): Claim[] {
    switch (op.op) {
        case "zoom":
            // The editor refuses two zooms of one target at a time; a zoom of the canvas may meet one of the picture.
            return [{ what: `zoom ${op.target ?? "picture"}`, fromSec: toSec(op.from), toSec: toSec(op.to) }];
        case "text": {
            const box = textBox(op, { x: op.x ?? 0.5, y: op.y ?? 0.12 }, undefined, looks);
            return [{ what: "text", fromSec: toSec(op.from), toSec: toSec(op.to), box }];
        }
        case "layerAdd": {
            const times = { fromSec: (op.startUs ?? 0) / 1e6, toSec: op.endUs ? op.endUs / 1e6 : ALWAYS.toSec };
            const group = op.source && !LAYOUT_LAYERS.has(op.name ?? "") ? "insert" : "";
            const box = group ? cardBox(op) : undefined;
            return [{ what: `layer ${op.source ?? op.file} ${op.behind ?? ""} ${group}`, ...times, box }];
        }
        case "look":
            // It draws nothing by itself, and another look has another id.
            return [];
        case "shape":
            // Two marks may stand beside each other: each goes with its own thing.
            return [];
        case "redact":
        case "audioMute":
            // Two parts may be hidden at once, and a blur never takes anything from another. Two silences may meet. A
            // voice-only sound and a bleep may too, because the mute stays on the lane.
            return [];
        case "voiceover": {
            const fromSec = toSec(op.at ?? 0);
            return [
                {
                    what: "sound effect",
                    fromSec,
                    toSec: fromSec + (takeSeconds(op.file ?? "") ?? soundSeconds(op.file)),
                },
            ];
        }
        case "speed":
        case "cut":
        case "keep":
            return [{ what: "clock", fromSec: toSec(op.from), toSec: toSec(op.to) }];
        case "frame": {
            const { op: _op, ...fields } = op;
            return Object.entries(fields).map(([field, value]) => ({
                what: `frame ${field}`,
                ...ALWAYS,
                value: SafeJSON.stringify(value),
            }));
        }
        default: {
            const { op: name, ...fields } = op;
            return [{ what: name, ...ALWAYS, value: SafeJSON.stringify(fields) }];
        }
    }
}

function claimsIn(ops: readonly EditOp[]): Claim[] {
    const looks = looksOf(ops);
    return ops.flatMap((op) => claimsOf(op, looks));
}

function clash(a: Claim, b: Claim): boolean {
    if (a.what !== b.what || a.fromSec >= b.toSec || b.fromSec >= a.toSec) {
        return false;
    }

    if (a.box && b.box) {
        return overlap(a.box, b.box);
    }

    return a.value === undefined || a.value !== b.value;
}

/**
 * Whether two proposals cannot stand in one clip together. Two texts over each other are ugly and not wrong, so a person
 * may want them: `textsMayMeet`.
 */
export function fights(
    a: Pick<Proposal, "ops" | "effect">,
    b: Pick<Proposal, "ops" | "effect">,
    { textsMayMeet = false }: { textsMayMeet?: boolean } = {}
): boolean {
    if (a.effect !== b.effect && CAPTION_EFFECTS.has(a.effect) && CAPTION_EFFECTS.has(b.effect)) {
        return true;
    }

    const claims = claimsIn(b.ops);
    return claimsIn(a.ops).some(
        (claim) => !(textsMayMeet && claim.what === "text") && claims.some((other) => clash(claim, other))
    );
}
