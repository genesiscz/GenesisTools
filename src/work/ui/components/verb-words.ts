import { quotedTitle } from "@app/work/ui/lib/refusal";
import { formatCount } from "@genesiscz/utils/format";

/**
 * What the button of a verb that needs words waits for while its field is empty (W-16): a finish needs its proof, a
 * drop and a reopen their reason. The board's dialog, the grid's state menu, the item keys and the bulk bar say it
 * under the field and in the button's tooltip, so no button is off without a reason.
 */
export const VERB_MISSING = {
    finish: "Write the proof first.",
    drop: "Write why first.",
    reopen: "Write what is still wrong first.",
} as const satisfies Record<string, string>;

function needsWords(verb: string): verb is keyof typeof VERB_MISSING {
    return Object.hasOwn(VERB_MISSING, verb);
}

/** The words for a verb's empty field, or undefined for a verb that needs none. */
export function verbMissing(verb: string): string | undefined {
    return needsWords(verb) ? VERB_MISSING[verb] : undefined;
}

/**
 * The line over a verb's field when its words came back from an earlier visit (`KeptLine`): the board's dialog, the
 * grid's state menu, the item keys, the bulk bar and triage say the same.
 */
const VERB_KEPT = {
    finish: "Not sent yet: your proof from",
    drop: "Not sent yet: your reason from",
    reopen: "Not sent yet: your reason from",
    confirm: "Not sent yet: your note from",
} as const satisfies Record<string, string>;

function hasKept(verb: string): verb is keyof typeof VERB_KEPT {
    return Object.hasOwn(VERB_KEPT, verb);
}

export function verbKept(verb: string): string {
    return hasKept(verb) ? VERB_KEPT[verb] : "Not sent yet: your words from";
}

/**
 * What a verb that takes words does, for one item or for several (Y-10): the board's dialog, the bulk bar and triage
 * say the same sentence, in the singular for one item.
 */
const VERB_EFFECT = {
    finish: {
        one: "It closes as done. The proof goes into its log.",
        many: "They close as done. The proof goes into the log of each item.",
    },
    drop: {
        one: "Nobody will do it. The reason goes into its log.",
        many: "Nobody will do them. The reason goes into the log of each item.",
    },
    reopen: {
        one: "It opens again, and its worker is told. The reason goes into its log.",
        many: "They open again, and each worker is told. The reason goes into the log of each item.",
    },
} as const satisfies Record<keyof typeof VERB_MISSING, { one: string; many: string }>;

export function verbEffect(verb: keyof typeof VERB_EFFECT, count: number): string {
    return count === 1 ? VERB_EFFECT[verb].one : VERB_EFFECT[verb].many;
}

/** The button that runs a verb: "Drop item" for one, "Drop 3 items" for several, the same in every dialog (Z-05). */
export function verbConfirm(verb: string, count: number): string {
    return count === 1 ? `${verb} item` : `${verb} ${formatCount(count, "item")}`;
}

/** The heading of a verb's dialog: one item by its title ('Drop "Payment step"'), several by their count ("Drop 3 items"). */
export function verbHeading(verb: string, count: number, title: string | undefined): string {
    return count === 1 && title !== undefined
        ? `${verb} ${quotedTitle(title)}`
        : `${verb} ${formatCount(count, "item")}`;
}
