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
