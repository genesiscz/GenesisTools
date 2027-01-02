import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import { factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import { foldChat } from "../words";
import { sec } from "./make";

const SAYS_NO = /^nek+lip/u;
const TOGETHER_SEC = 6;

const PARAMS = defineParams([
    {
        id: "action",
        label: "What to do about it",
        kind: "choice",
        options: [
            { id: "tell", title: "Only tell me" },
            { id: "cut", title: "Cut these words out" },
        ],
        default: "tell",
        main: true,
    },
    {
        id: "room",
        label: "Seconds to cut before and after",
        kind: "number",
        min: 0,
        max: 10,
        step: 0.1,
        unit: "seconds",
        default: 1,
        main: true,
        after: "action",
    },
]);

interface SaidNo {
    heard: string;
    fromSec: number;
    toSec: number;
}

const refusals = defineFact<SaidNo>({
    id: "do-not-clip-words",
    phrase: 'somebody says "neklipujte", "neklipovat" or "neklipuj"',
    none: "nobody says that this may not be clipped",
    find({ facts }) {
        const found: SaidNo[] = [];

        for (const word of factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec)) {
            const last = found.at(-1);

            if (!SAYS_NO.test(foldChat(word.text).replace(/^[^\p{L}]+/u, ""))) {
                continue;
            }

            if (last && word.fromSec - last.toSec < TOGETHER_SEC) {
                last.toSec = word.toSec;
            } else {
                found.push({ heard: word.text.replace(/[^\p{L}]/gu, ""), fromSec: word.fromSec, toSec: word.toSec });
            }
        }

        return found.map((data) => ({
            fromSec: data.fromSec,
            toSec: data.toSec,
            peakSec: data.fromSec,
            score: 1,
            sure: 1,
            say: `somebody says "${data.heard}"`,
            data,
        }));
    },
});

/** "Todle mi nikdo neklipujte" is often a joke, so the moment is marked and a person decides. */
export class DoNotClip extends ClipEffect<typeof PARAMS> {
    readonly id = "do-not-clip";
    readonly title = "Do not clip this";
    readonly about = 'Marks where somebody says "neklipujte", "neklipovat" and "neklipuj".';
    readonly group = "guards";
    readonly worth = 1;
    readonly guard = true;
    readonly onlyHere = ["action"];
    readonly limits = { perClip: 20, apartSec: 0, notWith: [] };
    readonly params = PARAMS;
    readonly when = refusals;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts }: Scene): Built | Refused {
        const said = refusals.of(moment);

        if (!said) {
            return refuse("nobody says there that this may not be clipped");
        }

        const cut = {
            op: "cut",
            from: sec(said.fromSec - own.room),
            to: sec(Math.min(facts.durationSec, said.toSec + own.room)),
        } as const;
        return {
            ops: own.action === "cut" ? [cut] : [],
            does: "",
            reason: `Somebody says "${said.heard}" at ${clockAt(said.fromSec)}. It can be a joke, so listen to it before you publish the clip.`,
        };
    }
}

export const doNotClip = new DoNotClip();
