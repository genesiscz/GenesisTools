import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import type { ClipContext } from "../proposals";
import { bare } from "../swears";
import type { Span } from "./cover";
import { letterWay } from "./letter-ways";
import { levelNamed } from "./levels";
import { rudeness } from "./said-rudely";

/**
 * The texts that stand on the picture, without the words that nobody hears. A level can also keep rude words out of every
 * text: then the hook and a message of the chat have dots, too.
 */

type Knows = Pick<ClipContext, "hidden" | "language" | "streamer" | "swears"> & {
    look: Pick<ClipContext["look"], "audience">;
};

export function cleanText(text: string, context: Knows, during?: Span): string {
    const { hidden = [], language, look } = context;
    const { cleanTexts } = levelNamed(look.audience);
    return text
        .split(/(\s+)/u)
        .map((token) => {
            const word = bare(token);

            if (!word) {
                return token;
            }

            const level = rudeness(token, context);
            const own = hidden.find(
                (part) =>
                    bare(part.text) === word &&
                    // A harmless word is only hidden where he hid it.
                    (level !== undefined || !during || (part.fromSec < during.toSec && part.toSec > during.fromSec))
            );
            const isOut = level !== undefined && cleanTexts.includes(level);

            if (!own && !isOut) {
                return token;
            }

            // A word that nobody hid gets the usual dots, never the way or the other word of an unrelated one.
            return letterWay(own?.letters ?? "dots").write(token, { instead: own?.instead ?? null, language });
        })
        .join("");
}

const wordsIn = (text: string) => text.split(/\s+/u).filter(Boolean).length;

/** The operations of an effect with clean texts. What it says about its texts to the person stays as it was written. */
export function cleanOps(ops: readonly EditOp[], context: Knows): EditOp[] {
    return ops.map((op) => {
        if (op.op === "text") {
            const text = cleanText(op.text, context, { fromSec: Number(op.from), toSec: Number(op.to) });
            // The times of the words count them one by one.
            const { words, ...rest } = op;
            return text === op.text
                ? op
                : { ...rest, text, ...(words && wordsIn(text) === wordsIn(op.text) ? { words } : {}) };
        }

        if (op.op === "introCard") {
            return {
                ...op,
                ...(op.title ? { title: cleanText(op.title, context) } : {}),
                ...(op.subtitle ? { subtitle: cleanText(op.subtitle, context) } : {}),
            };
        }

        return op;
    });
}
