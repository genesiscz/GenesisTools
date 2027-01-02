import { expect, test } from "bun:test";
import type { SaidWord, Turn } from "./detector";
import { exchangesOf, placeOf } from "./exchange";
import { marksFrom } from "./marks";

/** Talk as "A: words", half a second for each word. */
function talk(...lines: string[]): { words: SaidWord[]; turns: Turn[] } {
    const words: SaidWord[] = [];
    const turns: Turn[] = [];

    for (const line of lines) {
        const [speaker, said] = line.split(": ");
        const fromSec = words.length / 2;

        for (const text of said.split(" ")) {
            words.push({ text, speaker, estimated: false, fromSec: words.length / 2, toSec: words.length / 2 + 0.4 });
        }

        turns.push({ speaker, fromSec, toSec: words.length / 2 });
    }

    return { words, turns };
}

test("a question stands beside the answer of the other one, over an aha in between", () => {
    const { words, turns } = talk(
        "A: Dobrý den. Kde jste byl v pondělí večer?",
        "B: V pondělí jsem byl doma",
        "A: aha",
        "B: a díval jsem se na televizi.",
        "A: To je všechno, děkuji vám.",
        "B: Já vám taky děkuji."
    );
    expect(exchangesOf(words, turns).map(({ question, answer }) => [question.text, answer.text])).toEqual([
        ["Dobrý den. Kde jste byl v pondělí večer?", "V pondělí jsem byl doma a díval jsem se na televizi."],
    ]);
});

test("without marks the first word asks, and a statement is never made a question", () => {
    const { words, turns } = talk(
        "A: proč jste to udělal",
        "B: to je dobrá otázka",
        "A: what I mean is this.",
        "B: I see it now"
    );
    expect(exchangesOf(words, turns)).toHaveLength(1);
});

test("a quote is found with its time and its speaker, and one that nobody said is not", () => {
    const { words } = talk("A: Kde jste byl?", "B: Byl jsem doma, sám.");
    expect(placeOf("„byl jsem doma“", words)).toEqual({ fromSec: 1.5, toSec: 2.9, speaker: "B" });
    expect(placeOf("byl? Byl jsem", words)?.speaker).toBeNull();
    expect(placeOf("byl jsem venku", words)).toBeNull();
    expect(placeOf("…", words)).toBeNull();
});

test("a mark stands on words that were said, in the exchange that was named", () => {
    const { words } = talk("A: Where were you?", "B: I was at home.", "A: And on Sunday?", "B: I was at home.");
    const person = { kind: "person" } as const;
    const { marks, dropped } = marksFrom(
        [
            { property: "can-be-checked", quotes: [{ quote: "at home", within: { fromSec: 5, toSec: 9 } }] },
            { property: "replies", quotes: [{ quote: "I was in Brno" }] },
            { property: "does-not-fit", quotes: [{ quote: "at home" }] },
            { property: "differs-from-record", quotes: [{ quote: "at home" }] },
        ],
        words,
        person
    );

    expect(marks.map(({ id, passages }) => [id, passages[0].speaker])).toEqual([["can-be-checked/6.00", "B"]]);
    expect(dropped.map(({ because }) => because)).toEqual([
        'nobody said "I was in Brno"',
        '"does-not-fit" needs 2 quotes',
        "it needs the link of the record",
    ]);
    expect(
        marksFrom(
            [{ property: "differs-from-record", quotes: [{ quote: "at home" }], source: "https://example.org/r" }],
            words,
            { kind: "model", model: "made" }
        ).marks
    ).toEqual([]);
});
