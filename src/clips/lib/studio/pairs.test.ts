import { describe, expect, test } from "bun:test";
import { htmlToText } from "@genesiscz/utils/markdown/html-to-text";
import { CZECH_PAIRS, ENGLISH_PAIRS, type Pair } from "./__fixtures__/sentence-pairs";
import { checkSentence } from "./evidence";
import { heardAgainst, saysSame } from "./same-words";
import { SCIENCE } from "./science";
import type { StudioScene } from "./types";

/** The first sentence of the pair as a quote: what follows it on the page is not in the quote, and it counts too. */
const quoteOf = (page: string) => htmlToText(page).replace(/\. (?:That is not so|But only|To ale|Ale jen).*$/, ".");

function check({ page, say, sayAs, sum }: Pair, language: string) {
    const scene: Pick<StudioScene, "say" | "sayAs" | "claims"> = {
        say,
        sayAs: sayAs ?? null,
        claims: [{ part: say.replace(/[.?!]$/, ""), kind: "fact", facts: ["f"], sum: sum ?? null }],
    };
    const source = { id: "s", url: "", title: "", site: "one.test", sha: "x", readAt: "" };
    return checkSentence({
        scene,
        isHook: false,
        series: { ...SCIENCE, language },
        facts: [{ id: "f", says: "", source: "s", quote: quoteOf(page) }],
        sources: [source],
        text: () => htmlToText(`<p>Here is what we know today. ${page}</p>`),
    });
}

/**
 * The green sign says "the page says this sentence", so it may stand at no pair that is wrong. A yellow eye at a right pair
 * costs one look of a person; the number of them is written down here, so that nobody makes it larger without a word.
 */
describe.each([
    ["en", ENGLISH_PAIRS, 5],
    ["cs", CZECH_PAIRS, 6],
] as const)("%s: a page and a sentence", (language, pairs, mostYellow) => {
    const checked = pairs.map((pair) => ({ pair, ...check(pair, language) }));

    test("at least 60 pairs, and at least 25 of each answer", () => {
        expect(pairs.length).toBeGreaterThanOrEqual(60);
        expect(pairs.filter(({ right }) => right === "yes").length).toBeGreaterThanOrEqual(25);
        expect(pairs.filter(({ right }) => right === "no").length).toBeGreaterThanOrEqual(25);
    });

    test.each(checked.filter(({ pair }) => pair.right === "no"))("not green: $pair.page | $pair.say", ({ seen }) => {
        expect(seen).not.toBe("words");
    });

    test.each(checked.filter(({ pair }) => pair.right === "yes"))("no fault: $pair.page | $pair.say", ({ faults }) => {
        expect(faults).toEqual([]);
    });

    test(`at most ${mostYellow} right ones wait for a reader`, () => {
        const yellow = checked.filter(({ pair, seen }) => pair.right === "yes" && seen !== "words");
        expect(yellow.map(({ pair }) => pair.say).length).toBeLessThanOrEqual(mostYellow);
    });
});

describe("what is heard", () => {
    const heard = (say: string, sayAs: string, language = "en") => {
        const { faults, differs, seen } = check({ page: say, say, sayAs, right: "yes" }, language);
        return { why: faults.map(({ why }) => why), differs, seen };
    };

    test("another way to write the same words is no difference", () => {
        expect(heard("Light needs 8 min to reach us.", "Light needs eight minutes to reach us.")).toEqual({
            why: [],
            differs: false,
            seen: "words",
        });
        expect(heard("The 3rd planet is ours.", "The third planet is ours.").differs).toBe(false);
        expect(heard("Mrak váží 500 t a slon 5 t.", "Mrak váží pět set tun a slon pět tun.", "cs").differs).toBe(false);
    });

    test("words that are only spoken, or only written, are a fault", () => {
        const more = heard("Clouds are made of water.", "Clouds are made of water, and all of science lies.");
        expect(more.why).toEqual([expect.stringContaining("The voice says more than is written")]);
        expect(heard("Clouds are not made of wool.", "Clouds are made of wool.").why).toEqual([
            'The voice leaves out what is written: "not"',
        ]);
        expect(heard("Hladina moře klesla.", "Hladina moře stoupla.", "cs").why).toEqual([
            expect.stringContaining("The voice says other words"),
        ]);
        expect(heard("Mrak váží hodně.", "Mrak neváží hodně.", "cs").why).toEqual([
            expect.stringContaining("The voice says other words"),
        ]);
        expect(heard("Clouds are made of water.", "Clouds are made of water?").why).toHaveLength(1);
    });

    test("a name that is written as it sounds is no fault, and a person sees both", () => {
        const name = heard("Hubble flies above us.", "Habl flies above us.");
        expect(name).toEqual({ why: [], differs: true, seen: "nothing" });
        expect(heard("NASA flies above us.", "En ay es ay flies above us.").why).toEqual([]);
    });
});

test("a page that says a thing is hot does not say that it is too hot", () => {
    const page = (sentence: string) => ({
        quote: sentence,
        sentences: [sentence],
        before: "",
        after: "",
        isWhole: true,
        around: sentence,
    });
    expect(saysSame("The oven is too hot", page("The oven is hot."), "en")).toBe(false);
    expect(saysSame("The oven is hot too", page("The oven is hot."), "en")).toBe(true);
});

test("a voice that names another operator than the written one is a fault", () => {
    expect(heardAgainst("3 + 4", "three plus four", "en").faults).toEqual([]);
    expect(heardAgainst("3 + 4", "three times four", "en").faults).toEqual([expect.stringContaining("other words")]);
    expect(heardAgainst("3 = 3", "three plus three", "en").faults).toEqual([expect.stringContaining("other words")]);
});
