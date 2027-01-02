import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { madeInterview } from "../test-interview";
import { type Blank, emptyBlank, problemsOf } from "./blank";
import { readFilled, takeFile, withBlanks } from "./fill";
import { markdownOf, writeReport } from "./report";
import { factsOf, placeIn, sheetOf } from "./sheet";

const dir = makeTempDir("judge-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const made = madeInterview();
const sheet = sheetOf({ ...made, now: new Date("2027-01-01T20:00:00Z") });
const moment = sheet.moments.find(({ said }) => said?.includes("remember"));

if (!moment) {
    throw new Error("the made interview has no answer about remembering");
}

const good: Blank = {
    description: "The voice is higher here than in the other answers, and something is not remembered.",
    proofs: [{ id: moment.id, why: "at 1:25 the middle of the pitch is 150 Hz" }],
    against: [{ id: null, why: "A longer question alone can raise a voice." }],
    confidence: 0.7,
    settles: "The same question asked again on another day.",
};

describe("the judge file", () => {
    test("holds the moments with their values, words and meter, the clues with their studies, and empty blanks", () => {
        expect(moment.speaker).toBe("Guest");
        expect(moment.question).toBe("What time did you leave the house?");
        expect(moment.meter.value).toBeGreaterThan(50);
        expect(moment.rows.map(({ clue }) => clue)).toContain("memory-gaps");
        expect(moment.judge).toEqual(emptyBlank());
        // The eight questions are no moments: each stands with its answer.
        expect(sheet.moments.map(({ speaker }) => speaker)).toEqual(Array.from({ length: 8 }, () => "Guest"));
        expect(sheet.clues.pitch?.sources.length).toBeGreaterThan(0);
        expect(sheet.clues["memory-gaps"]?.values).toBe(1);
        expect(sheet.fill.how.join(" ")).toContain("Change nothing else");
        expect(SafeJSON.stringify(sheet)).not.toContain("/made/");
    });

    test("fewer moments are chosen by what is in them and never by the meter, in the order of the movie", () => {
        const few = sheetOf({ ...made, moments: 2 });
        expect(few.moments).toHaveLength(2);
        expect(few.left).toContain("the meter had no say");
        expect(few.moments[0].fromSec).toBeLessThan(few.moments[1].fromSec);
        expect(few.moments.map(({ id }) => id)).toContain(moment.id);
        expect(sheetOf({ ...made, moments: [moment.id] }).moments.map(({ id }) => id)).toEqual([moment.id]);
    });
});

test("what only a model answered leaves the comparison open until a person agrees", () => {
    const stateOf = (...given: Parameters<typeof madeInterview>) =>
        madeInterview(...given).metered.find(({ moment: one }) => one.id === moment.id)?.meter.state;
    expect(stateOf({ kind: "model", model: "made-model" })).toBe("open");
    expect(stateOf({ kind: "model", model: "made-model" }, true)).toBe("leans");
    expect(stateOf()).toBe("leans");
});

describe("a blank", () => {
    const facts = factsOf(sheet);

    test("is taken when it names its proof and its numbers stand there", () => {
        expect(problemsOf(good, facts)).toEqual([]);
        expect(problemsOf(emptyBlank(), facts)).toEqual([]);
    });

    test("is refused with a reason for a missing field, an unknown row and an invented number", () => {
        expect(problemsOf({ ...good, proofs: [] }, facts)).toContain("it names no proof");
        expect(problemsOf({ ...good, against: [], confidence: null }, facts)).toEqual([
            "it says nothing against itself",
            "it has no confidence",
        ]);
        expect(problemsOf({ ...good, proofs: [{ id: "tilt/face:1/3.00", why: "made up" }] }, facts)).toEqual([
            "there is no row tilt/face:1/3.00",
        ]);
        expect(problemsOf({ ...good, description: "The voice reaches 215 Hz." }, facts)).toEqual([
            "215 stands in none of the rows that it names",
        ]);
        expect(problemsOf({ ...emptyBlank(), confidence: 0.9 }, facts)).toEqual(["it has no description"]);
    });

    test("judges no person and names no feeling, and may explain the meter", () => {
        for (const description of [
            "This speaker is lying.",
            "Mluvčí lže.",
            "Je nervózní.",
            "This is no sign of a lie.",
            "The meter shows that this speaker lied.",
            "Zní to neupřímně.",
        ]) {
            expect(problemsOf({ ...good, description }, facts)).toHaveLength(1);
        }

        for (const description of [
            "The meter says that such a moment is a little more expected in a lie, mostly because of the pitch.",
            "Podle ukazatele je takový okamžik u lži jen o málo častější.",
            "The peak lies above the others.",
            "Ležel na gauči.",
            "Vzal lžíci.",
        ]) {
            expect(problemsOf({ ...good, description }, facts)).toEqual([]);
        }
    });
});

describe("a filled-in file", () => {
    const filledIn = () => {
        const copy = structuredClone(sheet);
        copy.fill.by = "made-model";
        const own = copy.moments.find(({ id }) => id === moment.id);

        if (own) {
            own.judge = good;
        }

        copy.whole.judge = { ...good, description: "This speaker is a liar." };
        return copy;
    };
    const taken = (copy: ReturnType<typeof filledIn>) => takeFile(readFilled(SafeJSON.stringify(copy)), sheet);

    test("gives only its good blanks, and the bad ones come back with the reason", () => {
        const { filled, refused, changed } = taken(filledIn());
        expect(filled.moments).toEqual([{ id: moment.id, judge: good }]);
        expect(refused.map(({ place }) => place)).toEqual(["whole"]);
        expect(changed).toEqual([]);
    });

    test("cannot change a measured value or the meter", () => {
        const copy = filledIn();
        const own = copy.moments.find(({ id }) => id === moment.id);

        if (own) {
            own.meter = { ...own.meter, value: 99, title: "9.9 times more expected in a lie than in a truth" };
        }

        const { filled, changed } = taken(copy);
        expect(changed).toEqual([`moment ${moment.id}`]);
        const back = withBlanks(sheet, filled, "made-model").moments.find(({ id }) => id === moment.id);
        expect(back?.meter).toEqual(moment.meter);
        expect(back?.judge).toEqual(good);
    });

    test("is refused when it is another file", () => {
        expect(() => readFilled("{}")).toThrow("This is no readout file");
    });
});

test("a place of the file is said in words, and a value outside the moments says whose it is", () => {
    const [clue, { title }] = Object.entries(sheet.clues)[0];
    expect(placeIn(sheet, `moment ${moment.id}`)).toBe(`The moment at ${moment.at} of ${moment.speaker}`);
    expect(placeIn(sheet, `clue ${clue}`)).toBe(`The clue "${title}"`);
    expect(placeIn(sheet, "whole")).toBe("The whole video");

    const outside = { ...sheet, moments: [], whole: { ...sheet.whole, rows: moment.rows } };
    expect(markdownOf({ ...outside, refused: [], changed: [] })).toContain(`| ${moment.rows[0].who} |`);
});

test("the report says the same as Markdown and as a page", async () => {
    const filled = withBlanks(
        sheet,
        { whole: emptyBlank(), clues: [], moments: [{ id: moment.id, judge: good }] },
        "made-model"
    );
    const report = { ...filled, refused: [{ place: "whole", because: ["it names no proof"] }], changed: [] };
    const text = markdownOf(report);
    expect(text).toContain("# Readout: interview.mp4");
    expect(text).toContain("This is not the chance that somebody lies.");
    expect(text).toContain("made-model (70% sure that this follows from its proofs)");
    expect(text).toContain(`**Lie meter: ${moment.meter.title}**`);
    expect(text).toContain("whole: it names no proof");

    const files = await writeReport(report, join(dir, "report"), ["md"]);
    expect(files.every((path) => existsSync(path))).toBe(true);
    expect(readFileSync(join(dir, "report", "readout.md"), "utf8")).toBe(text);
});
