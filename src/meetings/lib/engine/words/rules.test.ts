import { describe, expect, test } from "bun:test";
import { speakerGender } from "@genesiscz/utils/transcribe/languages/cs-gender";
import { givenNameOf, NameListener, nameGender } from "@genesiscz/utils/transcribe/languages/cs-names";
import { nameByRules } from "./rules";
import type { WordsInput, WordsLine } from "./types";

/** An invented meeting: `voice: text`, where R voices are heard by the microphone and `?` is a line without a voice. */
function meeting(people: string[], script: string): WordsInput {
    const lines = script
        .trim()
        .split("\n")
        .map((row, line): WordsLine => {
            const [voice, text] = [row.slice(0, row.indexOf(":")).trim(), row.slice(row.indexOf(":") + 1).trim()];
            return {
                line,
                voice: voice === "?" ? undefined : voice,
                side: voice.startsWith("R") ? "mic" : "call",
                text,
            };
        });
    return { language: "cs", people: people.map((name, index) => ({ name, self: index === 0 })), lines };
}

const PEOPLE = ["Bob Vzorný", "Alice Příkladová", "Zkušební Tomáš (XY)", "Vašek Ukázka"];
const PLANNING = meeting(
    PEOPLE,
    `R1: Tomáši, jak to vypadá s tím nasazením?
     C1: Já jsem to včera dodělal, chybí jenom testy.
     R1: Dobře. Alice, a co ty?
     C2: Já jsem psala tu dokumentaci a potom jsem volala zákazníkovi.
     R1: Super. Tomáši, stihneš to do pátku?
     C1: Stihnu, ale Alice mi musí poslat ty texty.
     C2: Poslala jsem je ráno.
     ?: Jo.
     R1: Tak jo, Tomáši, díky.
     C1: Není zač, Bobe.
     R1: Já bych byl rád, kdybychom to měli hotové.`
);

function named(input: WordsInput): Record<string, string | undefined> {
    return Object.fromEntries(nameByRules(input).map(({ voice, person }) => [voice, person]));
}

describe("nameByRules", () => {
    test("names a meeting from calls, verbs and the owner's microphone, and says why", () => {
        const names = nameByRules(PLANNING);
        expect(named(PLANNING)).toEqual({ R1: "Bob Vzorný", C1: "Zkušební Tomáš (XY)", C2: "Alice Příkladová" });
        expect(names.find(({ voice }) => voice === "C1")?.reasons).toEqual([
            { rule: "answers-a-call", lines: [0, 4, 8] },
            { rule: "own-verbs", lines: [1] },
            { rule: "calls-the-others", lines: [9] },
        ]);
    });

    test("never gives a voice the name it calls, even when that voice speaks most", () => {
        const input = meeting(
            PEOPLE,
            `C1: Tomáši, slyšíme se?
             C1: Tomáši, pošli mi to.
             C1: Tak já začnu, Tomáši.
             C1: Čekám.`
        );
        const [only] = nameByRules(input);
        expect(only?.person).toBeUndefined();
    });

    test("two people with one given name leave their voices open, and the owner's seat tells them apart", () => {
        const script = `X1: Petře, máš to?
             X2: Mám, Petře.
             X1: Petře, a kdy to pošleš?
             X2: Zítra, Petře.`;
        const people = ["Petr Vzorný", "Petr Zkušební"];
        expect(named(meeting(people, script.replaceAll("X", "C")))).toEqual({ C1: undefined, C2: undefined });
        expect(named(meeting(people, script.replaceAll("X1", "R1").replaceAll("X2", "C2")))).toEqual({
            R1: "Petr Vzorný",
            C2: "Petr Zkušební",
        });
    });

    test("the owner's microphone is no reason for a voice that is mostly off it", () => {
        const input = meeting(
            ["Petra Příkladová", "Tomáš Zkušební"],
            `C2: Petro, máš to?
             C1: Já jsem to udělala.
             C2: Petro, a testy?
             C1: Já jsem je psala.
             C2: Petro, a zákazník?
             C1: Já jsem mu volala.
             C2: Petro, hotovo?
             C1: Byla bych ráda.`
        );
        // One of the four lines of C1 is on the microphone, so the microphone counts against the owner there.
        const lines = input.lines.map((line, index): WordsLine => (index === 1 ? { ...line, side: "mic" } : line));
        const owner = nameByRules({ ...input, lines }).find(({ voice }) => voice === "C1");
        expect(owner?.person).toBe("Petra Příkladová");
        expect(owner?.reasons.map(({ rule }) => rule)).not.toContain("owner-microphone");
    });

    test("invited people who are never heard take no voice", () => {
        const more = ["Lenka Nepřítomná", "Petr Nepřítomný", "Hana Nepřítomná", "Karel Nepřítomný", "Jiří Nepřítomný"];
        const input = { ...PLANNING, people: [...PLANNING.people, ...more.map((name) => ({ name, self: false }))] };
        const names = Object.values(named(input)).filter((name) => name !== undefined);
        expect(names).toContain("Bob Vzorný");
        expect(names.filter((name) => more.includes(name))).toEqual([]);
    });

    test("a language without rules names nobody", () => {
        expect(nameByRules({ ...PLANNING, language: "en" }).every(({ person }) => person === undefined)).toBe(true);
    });
});

describe("Czech names and verbs in recognised speech", () => {
    test("a name is heard in its cases and short forms, and its form tells a call from a mention", () => {
        const heard = (text: string) =>
            new NameListener(["Zkušební Pavel", "Jana Vzorná", "jiri.example@example.com"])
                .hear(text)
                .map(({ word, use, bearers }) => [word, use, ...bearers]);
        expect(heard("Pavle, řekni Janě, ať počká na Jirku.")).toEqual([
            ["Pavle", "call", 0],
            ["Janě", "about", 1],
            ["Jirku", "about", 2],
        ]);
        expect(heard("Jano, viděl to pavel? Mluvil jsem s Pavlem a s Janou.")).toEqual([
            ["Jano", "call", 1],
            ["Pavlem", "about", 0],
            ["Janou", "about", 1],
        ]);
    });

    test("a common word that sounds like a name form is not a name", () => {
        expect(new NameListener(["Anna Vzorná", "Matěj Ukázka"]).hear("Ano. Máte to? Ani ne.")).toEqual([]);
    });

    test("the given name is found in either order, and a name both sexes use shows no gender", () => {
        expect(givenNameOf("Vzorná Simona (XY)")?.given).toBe("Simona");
        expect(["Vzorná Simona (XY)", "simon.vzorny", "Saša", "Qiu Vzorová", "Qiu Lin"].map(nameGender)).toEqual([
            "female",
            "male",
            "unknown",
            "female",
            "unknown",
        ]);
    });

    test("only the speaker's own verbs count, one for each marker", () => {
        expect(speakerGender("Dělala jsem to včera a byla bych ráda.")).toEqual({ female: 2, male: 0 });
        expect(speakerGender("Já jsem řekl, že ona přišla.")).toEqual({ female: 0, male: 1 });
        expect(speakerGender("Poslala mi mail, škola volala.")).toEqual({ female: 0, male: 0 });
    });
});

test("an answer counts once, and only between two people, whichever of the two voices speaks more", () => {
    // The second voice answers every call and speaks more, so it is placed before the voice that calls it.
    const script = (more: string) => `C1: Vašku, máš to?
         C2: Mám to.
         ${more}: Dobře.
         ${more}: Jasně.
         ${more}: Tak jo.`;
    const people = ["Bob Vzorný", "Vašek Ukázka", "Tomáš Zkušební"];
    const confidence = (more: string) =>
        nameByRules(meeting(people, script(more))).find(({ voice }) => voice === "C2")!.confidence;
    expect(confidence("C2")).toBeCloseTo(confidence("C1"), 6);
});
