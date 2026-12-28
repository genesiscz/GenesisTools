import { z } from "zod";
import { AUDIENCES } from "../../../audience/levels";

/** Who may watch a clip: the dial, and every rude word by itself. */

export const rudeWordSchema = z.object({
    id: z.string(),
    /** When the word itself is said, in seconds of the clip's movie. */
    fromSec: z.number(),
    toSec: z.number(),
    /** Empty: YouTube left it out, or nobody speaks there. */
    text: z.string(),
    /** What is read there now: the word, or what stands instead of it. */
    reads: z.string(),
    /** Null: no rude word; a person chose it. */
    level: z.enum(["strong", "mild"]).nullable(),
    estimated: z.boolean(),
    censored: z.boolean(),
    hidden: z.boolean(),
    /** When it is hidden, with the room around it. Null: it is heard. */
    cover: z.object({ fromSec: z.number(), toSec: z.number() }).nullable(),
    /** What the level says about it. */
    wanted: z.boolean(),
    /** "hand": he turned it over, and the level does not turn it back. */
    by: z.enum(["level", "hand"]),
    /** The proposal that hides it: proposal.tune changes how. */
    proposal: z.string().nullable(),
});

export const shownAudienceSchema = z.object({
    level: z.enum(AUDIENCES),
    /** Every step of the dial with what it would do, so that a hand sees it before it lets go. */
    levels: z.array(
        z.object({
            id: z.enum(AUDIENCES),
            title: z.string(),
            about: z.string(),
            hides: z.array(z.string()),
            shows: z.array(z.string()),
            say: z.string(),
        })
    ),
    words: z.array(rudeWordSchema),
    say: z.string(),
    /** So many words are as he said, and not as the level wants them. */
    byHand: z.number().int(),
    /** The words that are not as the level wants them, and nobody said so. clip.look with the same level turns them over. */
    open: z.array(z.string()),
});
