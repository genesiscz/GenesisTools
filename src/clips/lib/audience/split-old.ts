import { SafeJSON } from "@genesiscz/utils/json";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import type { MadeItem } from "../made-item";
import type { ParamValues } from "../params";
import type { Proposal, ProposalsFile, TunedEntry } from "../proposals";

/**
 * Before 2026-12-28 one proposal of "bleep" hid all strong words of a clip, or all mild ones, and its versions were the
 * sounds. Now each word is one, and the sound is a value of it. A saved list is split when it is read: every part keeps
 * the operations and the items that it has in the edit, so nothing changes in what plays.
 */

const EFFECT = "bleep";
const SOUND_OF: Readonly<Record<string, ParamValues>> = {
    bleep: { sound: "bleep" },
    duck: { sound: "duck" },
    horn: { sound: "horn" },
    bar: { sound: "silence", picture: "bar" },
};
/** The room around a word that was heard, for a list that does not say it. */
const PAD_SEC = 0.07;
const NEAR_SEC = 0.01;

const startOf = (op: EditOp): number | null =>
    op.op === "audioMute" || op.op === "redact" ? Number(op.from) : op.op === "voiceover" ? Number(op.at ?? 0) : null;

/** The old shape had versions; a hidden word of today has none. */
const isOld = (item: Proposal) => item.effect === EFFECT && item.variants !== undefined;

/** Where the edit keeps an item of a proposal, in seconds. */
function madeAt({ item }: MadeItem): number | null {
    const at = item.startUs ?? item.atUs;
    return typeof at === "number" ? at / 1e6 : null;
}

const numberIn = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

interface Part {
    proposal: Proposal;
    made: MadeItem[];
    tuned: TunedEntry | null;
}

function partsOf(old: Proposal, items: readonly MadeItem[], entry: TunedEntry | undefined): Part[] {
    const { variants: _variants, variant = "bleep", tuned: _tuned, ...rest } = old;
    const pad = numberIn(old.values?.wider) ?? PAD_SEC;
    const loud = numberIn(old.values?.loud);
    const chosen: ParamValues = {
        ...SOUND_OF[variant],
        ...(loud === undefined ? {} : { loud }),
        ...(entry?.values.wider === undefined ? {} : { wider: entry.values.wider }),
        ...(entry?.values.bar === undefined ? {} : { bar: entry.values.bar }),
    };
    return old.ops.flatMap((op): Part[] => {
        if (op.op !== "audioMute") {
            return [];
        }

        const [fromSec, toSec] = [Number(op.from), Number(op.to)];
        const isHere = (at: number | null) => at !== null && at >= fromSec - NEAR_SEC && at < toSec;
        const momentSec = Math.round((fromSec + pad) * 1000) / 1000;
        // The times that it hides stay exactly these, also when it is worked out again: two words can be under one tone.
        const values: ParamValues = { ...chosen, span: { fromSec, toSec } };
        return [
            {
                proposal: {
                    ...rest,
                    id: `${EFFECT}-${Math.round(momentSec * 10)}`,
                    ...{ atSec: fromSec, toSec, momentSec },
                    ops: old.ops.filter((other) => isHere(startOf(other))),
                    values: { ...old.values, ...values },
                    tuned: values,
                    // It was his only when he had changed the whole of it.
                    ...(old.changedInEditor ? { changedInEditor: true } : {}),
                },
                made: items.filter((item) => isHere(madeAt(item))),
                tuned: { effect: EFFECT, momentSec, values, ...(entry?.added ? { added: true } : {}) },
            },
        ];
    });
}

export function splitBleeps(file: ProposalsFile): ProposalsFile {
    const old = file.proposals.filter(isOld);

    if (old.length === 0) {
        return file;
    }

    const entryOf = (item: Proposal) => {
        const at = item.momentSec ?? item.atSec;
        return file.tuned?.find((entry) => entry.effect === EFFECT && Math.abs(entry.momentSec - at) < 0.75);
    };
    // One that was only an idea is no idea any more: the list of the rude words has every word.
    const parts = old
        .filter((item) => item.state !== "proposed")
        .flatMap((item) => partsOf(item, file.made?.[item.id] ?? [], entryOf(item)));
    const { made = {}, tuned = [] } = file;
    const isOldId = new Set(old.map((item) => item.id));
    const kept = Object.entries(made).filter(([id]) => !isOldId.has(id));
    const added = parts.filter((part) => part.proposal.state === "accepted");
    const others = file.proposals.filter((item) => !isOld(item));
    return {
        ...file,
        proposals: [...others, ...parts.map((part) => part.proposal)],
        ...(file.made
            ? {
                  made: {
                      ...Object.fromEntries(kept),
                      ...Object.fromEntries(added.map((part) => [part.proposal.id, part.made])),
                  },
              }
            : {}),
        ...(file.tuned || parts.length > 0
            ? {
                  tuned: [
                      ...tuned.filter((entry) => entry.effect !== EFFECT),
                      ...parts.flatMap((part) => part.tuned ?? []),
                  ],
              }
            : {}),
    };
}

/** For a test: whether a list has nothing left of the old shape. */
export const isSplit = (file: ProposalsFile): boolean =>
    SafeJSON.stringify(splitBleeps(file)) === SafeJSON.stringify(file);
