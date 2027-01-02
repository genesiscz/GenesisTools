import { expect, test } from "bun:test";
import { sentenceSet, spokenOf } from "./sentences";

test("the brackets of a sentence say where something must be found, and nobody speaks them", () => {
    const { words, known } = spokenOf("Well, [[I forgot]] the, um, name.");
    expect(words.map(({ text }) => text)).toEqual(["Well,", "I", "forgot", "the,", "um,", "name."]);
    expect(known).toEqual([{ fromSec: words[1].fromSec, toSec: words[2].toSec, value: null }]);
});

test("half of the sentences is kept back from whoever repairs the rules", async () => {
    const shown = await sentenceSet.shown({
        folder: "",
        isQuick: false,
        read: () => Promise.reject(new Error("a sentence has no film")),
    });
    expect(shown.filter(({ isKeptBack }) => isKeptBack)).toHaveLength(shown.length / 2);
});
