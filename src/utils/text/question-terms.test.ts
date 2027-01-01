import { describe, expect, test } from "bun:test";
import { heldTerms, passageOf, questionTerms, termsPattern, weighTerms } from "./question-terms";

const words = (question: string) => questionTerms(question).map(({ word }) => word);
const holds = (text: string, question: string) => heldTerms(text, questionTerms(question)).map(({ word }) => word);

describe("the words of a question", () => {
    test("function words of the three languages are left out", () => {
        expect(words("What did we say about the price of hosting?")).toEqual(["price", "hosting"]);
        expect(words("Co jsme řekli o ceně hostingu?")).toEqual(["ceně", "hostingu"]);
        expect(words("the of and")).toEqual([]);
    });

    test("a name and a number weigh more than another word, and the first word is no name", () => {
        const [first, name, number] = questionTerms("Smlouva with Petr 2026");
        expect([first?.weight, name?.weight, number?.weight]).toEqual([1, 1.5, 1.5]);
    });

    test("each form of a word finds the others, with and without accents", () => {
        expect(holds("Podepsali jsme smlouvu s dodavatelem.", "smlouva dodavatele")).toEqual(["smlouva", "dodavatele"]);
        expect(holds("one meeting", "meetings")).toEqual(["meetings"]);
        expect(holds("cenik", "ceník")).toEqual(["ceník"]);
        expect(holds("nothing here", "ceník")).toEqual([]);
    });

    test("a singular and a plural find each other, also where a Czech ending cuts one of them", () => {
        for (const [one, many] of [
            ["job", "jobs"],
            ["call", "calls"],
            ["email", "emails"],
            ["deal", "deals"],
        ]) {
            expect([holds(`one ${many} here`, one), holds(`one ${one} here`, many)]).toEqual([[one], [many]]);
            const pattern = new RegExp(termsPattern(questionTerms(many)), "i");
            expect([pattern.test(one), pattern.test(many)]).toEqual([true, true]);
        }

        expect(holds("the process and its calendar", "procesu calls")).toEqual(["procesu"]);
    });

    test("a word that few texts hold says more", () => {
        const terms = questionTerms("invoice server");
        const [invoice, server] = terms;
        const [rare, common] = weighTerms(terms, [[server!], [server!], [server!, invoice!]]);
        expect(rare!.weight).toBeGreaterThan(common!.weight);
    });
});

describe("a passage", () => {
    const filler = "word ".repeat(200);

    test("is the place where the words stand together", () => {
        const text = `The price is old. ${filler} The price of hosting is 40 euro. ${filler}`;
        const passage = passageOf(text, questionTerms("price of hosting"));
        expect(passage).toContain("price of hosting is 40 euro");
        expect(passage.length).toBeLessThan(300);
        expect(passage.startsWith("… ")).toBe(true);
        expect(passage.endsWith(" …")).toBe(true);
    });

    test("keeps the found word after a long word with no space, and before one", () => {
        const terms = questionTerms("hosting");
        expect(passageOf(`${"x".repeat(500)} hosting ${"tail ".repeat(60)}`, terms)).toContain("hosting");
        expect(passageOf(`${"word ".repeat(80)}hosting ${"y".repeat(500)}`, terms)).toContain("hosting");
    });

    test("a short text stays whole, on one line", () => {
        expect(passageOf("one\n  two", questionTerms("two"))).toBe("one two");
    });
});

test("the pattern finds a word with accents and without", () => {
    const pattern = new RegExp(termsPattern(questionTerms("dodávka smlouvy")), "i");
    expect(pattern.test("DODAVKA")).toBe(true);
    expect(pattern.test("nová dodávka")).toBe(true);
    expect(pattern.test("Smlouva")).toBe(true);
    expect(pattern.test("nic")).toBe(false);
});
