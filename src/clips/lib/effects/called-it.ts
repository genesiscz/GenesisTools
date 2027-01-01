import { writtenAt } from "../chat-lines";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { FactsFile } from "../facts";
import { factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import { foldChat } from "../words";
import { withoutNames } from "./chat-punchline";
import { TEXT_LOOK_LATER, WORDS, writeText } from "./text-parts";
import { label } from "./words-of";

/** Words with which somebody says what is going to happen, folded. A guess about words, so a person checks it. */
const FORETELLS =
    /(^|\s)(bude|budes|budou|spadne|spadnes|umre|umres|zemres|chcipne|chcipnes|prohraje|prohrajes|neda|nedas|nedame|nevyjde|vsadim|sazim|uvidite|gonna|will)(\s|$|[.!?,])/u;
const MIN_LEAD_SEC = 8;
const MAX_LEAD_SEC = 45;
const MAX_CHARS = 48;
const START_SEC = 2.6;
const MOST_CHOICES = 12;
const LOUD_Z = 2.5;

const PARAMS = defineParams([
    { id: "message", label: "Which message", kind: "choice", options: [], default: null, main: true },
    WORDS,
    { id: "at-start", label: "Show it at the start too", kind: "switch", default: true, main: true },
    { id: "says-when", label: "Say how long before it was written", kind: "switch", default: true },
    {
        id: "stay",
        label: "How long it stays",
        kind: "number",
        min: 1,
        max: 6,
        step: 0.1,
        unit: "seconds",
        default: START_SEC,
    },
    ...TEXT_LOOK_LATER,
]);

/** Where something happens: chat explodes, or the voice or a laugh jumps. */
export function payoffs(facts: FactsFile): number[] {
    return [
        ...factsOf(facts, "chat-spike").map((spike) => spike.fromSec),
        ...factsOf(facts, "loudness").flatMap((fact) => (fact.z >= LOUD_Z ? [fact.atSec] : [])),
        ...factsOf(facts, "sound").flatMap((fact) =>
            (fact.label === "laugh" || fact.label === "shout") && fact.score >= 0.6 ? [fact.fromSec] : []
        ),
        ...factsOf(facts, "signal").flatMap((fact) =>
            fact.id === "scream" && fact.score >= 0.6 ? [fact.fromSec] : []
        ),
    ].sort((a, b) => a - b);
}

interface Foretold {
    id: string;
    text: string;
    leadSec: number;
}

/**
 * The messages that say what is going to happen, written some time before a second. The chat is sorted once, and each
 * second looks only at the messages of its own lead window.
 */
function foretelling({ facts, context }: Scene): (atSec: number) => Foretold[] {
    const lines = factsOf(facts, "chat-line").sort((a, b) => writtenAt(a) - writtenAt(b));
    const read = new Map<number, string | null>();
    const textAt = (index: number): string | null => {
        let text = read.get(index);

        if (text === undefined) {
            const plain = withoutNames(lines[index].text, context.viewers);
            text = plain && plain.length <= MAX_CHARS && FORETELLS.test(foldChat(plain)) ? plain : null;
            read.set(index, text);
        }

        return text;
    };

    return (atSec) => {
        let [low, high] = [0, lines.length];

        while (low < high) {
            const middle = (low + high) >> 1;

            if (atSec - writtenAt(lines[middle]) > MAX_LEAD_SEC) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        const found: Foretold[] = [];

        for (let index = low; index < lines.length && atSec - writtenAt(lines[index]) >= MIN_LEAD_SEC; index++) {
            const text = textAt(index);

            if (text) {
                const written = writtenAt(lines[index]);
                const id = Bun.hash(`${text} ${written.toFixed(1)}`).toString(36);
                found.push({ id, text, leadSec: atSec - written });
            }
        }

        return found;
    };
}

const saw = defineFact<Foretold[]>({
    id: "foretold",
    phrase: "a message says what is going to happen, and 8 to 45 s later something does",
    none: "no message says what is going to happen before something does",
    find: (scene) => {
        const foretold = foretelling(scene);
        return payoffs(scene.facts)
            .filter((atSec) => atSec > START_SEC + 1)
            .flatMap((atSec) => {
                const messages = foretold(atSec);
                return messages.length > 0
                    ? [
                          {
                              fromSec: atSec,
                              toSec: atSec,
                              peakSec: atSec,
                              score: 0.5,
                              sure: 0.4,
                              say: `it was written ${Math.round(messages[0].leadSec)} s before`,
                              data: messages,
                          },
                      ]
                    : [];
            });
    },
});

export class CalledIt extends ClipEffect<typeof PARAMS> {
    readonly id = "called-it";
    readonly title = "The one who was right";
    readonly about =
        "A message that saw the moment coming is shown at the start and again when it happens. You check that it did.";
    readonly group = "chat";
    readonly size = "large";
    readonly worth = 0.8;
    readonly needs = ["chat"] as const;
    // Whether it really saw it coming is a reading that no rule here can make.
    readonly offAtFirst = true;
    readonly whyOff = "No rule can tell whether the message really saw the moment coming.";
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["chat-storm"] };
    readonly params = PARAMS;
    readonly when = saw;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const messages = saw.of(moment) ?? foretelling(scene)(moment.peakSec);
        const message = messages.find((item) => item.id === own.message) ?? messages[0];
        const text = own.text ?? message?.text;

        if (!text) {
            return refuse("no message says before that second what is going to happen");
        }

        // Words that a person typed instead are not what was written then, so no time is claimed for them.
        const quoted = message && text === message.text ? message : undefined;
        const lead = quoted && own["says-when"] ? Math.round(quoted.leadSec) : null;
        const shown = `💬 „${text}“`;
        const again = lead === null ? shown : `${shown}\n${label(context.language, "writtenBefore", { n: lead })}`;
        const written = [
            ...(own["at-start"] ? [{ text: shown, fromSec: 0.2 }] : []),
            { text: again, fromSec: moment.peakSec },
        ].map(({ text, fromSec }) =>
            writeText({
                scene,
                own,
                text,
                during: { fromSec, toSec: Math.min(facts.durationSec, fromSec + own.stay) },
                sizes: [0.048, 0.042],
                wanted: { x: 0.5, y: 0.68 },
                wrap: 0.84,
                others: "avoid",
                animate: { kind: "slideUp", ms: 250 },
                insists: own.text !== null || own.message !== null,
            })
        );
        const failed = written.find((item) => "refused" in item);

        if (failed && "refused" in failed) {
            return failed;
        }

        const made = written.flatMap((item) => ("refused" in item ? [] : [item]));
        return {
            ops: made.map((item) => item.op),
            does: "",
            reason: quoted
                ? `"${text}" was written ${Math.round(quoted.leadSec)} s before the moment at ${clockAt(moment.peakSec)}. Check that it means this moment.`
                : `Show "${text}" at ${clockAt(moment.peakSec)}.`,
            fromSec: own["at-start"] ? 0.2 : moment.peakSec,
            toSec: Math.min(facts.durationSec, moment.peakSec + own.stay),
            values: { ...made.at(-1)?.values, text, message: message?.id ?? null },
            options: { message: messages.slice(0, MOST_CHOICES).map((item) => ({ id: item.id, title: item.text })) },
        };
    }
}

export const calledIt = new CalledIt();
