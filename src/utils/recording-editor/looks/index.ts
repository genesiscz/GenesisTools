import { type TextLook, textLookSchema } from "../text-look";
import { CALM } from "./calm";
import { CINEMA } from "./cinema";
import { CLASSIC } from "./classic";
import { GAME } from "./game";
import { LOUD } from "./loud";
import { NEWS } from "./news";
import { NOTES } from "./notes";
import { PLAYFUL } from "./playful";
import type { LookRow, LookUse } from "./row";

/** The looks of captions and texts, in the order a person sees them. */
export const LOOKS: readonly LookRow[] = [...CLASSIC, ...CALM, ...LOUD, ...PLAYFUL, ...GAME, ...NEWS, ...CINEMA];

/** The library: one row for each look, whatever it is for. */
export const ALL_LOOKS: readonly LookRow[] = [...LOOKS, ...NOTES];

const BY_ID = new Map(ALL_LOOKS.map((row) => [row.id, row]));

const USES_WITHOUT_WORD: readonly LookUse[] = ["caption", "text"];

export function usesOf({ uses }: Pick<LookRow, "uses">): readonly LookUse[] {
    return uses ?? USES_WITHOUT_WORD;
}

export function looksFor(use: LookUse): LookRow[] {
    return ALL_LOOKS.filter((row) => usesOf(row).includes(use));
}

/** A look of the library with every default filled in, or undefined. */
export function libraryLook(id: string): TextLook | undefined {
    const row = BY_ID.get(id);
    return row && textLookSchema.parse({ title: row.title, ...row.look });
}

export { LOOK_GROUPS, LOOK_USES, type LookGroup, type LookRow, type LookUse } from "./row";
