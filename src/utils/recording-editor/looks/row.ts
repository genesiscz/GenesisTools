import type { TextLookInput } from "../text-look";

export const LOOK_GROUPS = ["calm", "loud", "playful", "game", "news", "cinema"] as const;
export type LookGroup = (typeof LOOK_GROUPS)[number];

/** What a look is made for. A "note" says who or what is in the picture: a name, and a smaller line under it. */
export const LOOK_USES = ["caption", "text", "note"] as const;
export type LookUse = (typeof LOOK_USES)[number];

/** One look of the library. */
export interface LookRow {
    id: string;
    /** The name a person reads. */
    title: string;
    group: LookGroup;
    /** Absent: captions and texts. */
    uses?: readonly LookUse[];
    /** One line: what it is good for. */
    about: string;
    look: TextLookInput;
}
