import { describe, expect, test } from "bun:test";
import { sayProved } from "./proved";
import type { ProofRow } from "./rows";
import { joinTables, type ProofTable, worseSets } from "./table";

const row = (more: Partial<ProofRow> = {}): ProofRow => ({
    detector: "pitch",
    condition: "as made",
    source: "reference",
    isKeptBack: false,
    quantity: "pitch",
    people: 10,
    hours: 0.5,
    known: 10,
    told: 10,
    cannotSay: 0,
    missed: 0,
    wrong: 0,
    middleMiss: 1.52,
    farMiss: 6.04,
    inside: { share: 0.95, low: 0.8, high: 1, of: 10 },
    found: { share: 1, low: 0.7, high: 1, of: 10 },
    ...more,
});
const table = (rows: ProofRow[], version = 2): ProofTable => ({
    version: 1,
    sets: { larynx: { at: "2027-01-02T00:00:00Z", what: "people", versions: { pitch: version }, rows } },
});

describe("what a clue says of itself", () => {
    test("is the distance from the true value, and where the stated error was too small", () => {
        const noisy = row({ condition: "noise", inside: { share: 0.6, low: 0.3, high: 0.8, of: 10 } });
        expect(sayProved({ id: "pitch", version: 2 }, table([row(), noisy]))).toEqual([
            "Tested on 10 people, as made: half of the values were off by less than 1.5 Hz, and 19 of 20 by less than 6.0 Hz; the true value lay inside the stated error in 95%.",
            "Its stated error was too small with noise (60%).",
        ]);
    });

    test("comes from the half that was kept back, when there is one", () => {
        const [said] = sayProved({ id: "pitch", version: 2 }, table([row(), row({ isKeptBack: true, people: 7 })]));
        expect(said).toStartWith("Tested on 7 people");
    });

    test("of a thing that is there or not, how many were found and made up", () => {
        const laugh = row({
            detector: "laugh",
            middleMiss: null,
            farMiss: null,
            inside: null,
            wrong: 3,
            found: { share: 0.3, low: 0.2, high: 0.4, of: 40 },
        });
        expect(sayProved({ id: "laugh", version: 1 }, table([laugh]))[0]).toBe(
            "Tested on 10 people, as made: it found 30% of what was there (20% to 40%); it made up 3 in 30 minutes."
        );
    });

    test("names an older version, and says when nothing was tested", () => {
        expect(sayProved({ id: "pitch", version: 3 }, table([row()]))).toContain(
            "That was an older version of the rule."
        );
        expect(sayProved({ id: "tilt", version: 1 }, table([row()]))).toEqual([
            "Not tested on material whose answer is known.",
        ]);
    });
});

test("a run of one set leaves the others as they were, and only what ran can be worse", () => {
    const old = table([row()]);
    const other: ProofTable = { version: 1, sets: { laughs: { ...old.sets.larynx, rows: [] } } };
    expect(Object.keys(joinTables(old, other).sets)).toEqual(["larynx", "laughs"]);
    expect(worseSets(other, old)).toEqual([]);
    expect(worseSets(table([row({ inside: { share: 0.2, low: 0, high: 0.5, of: 10 } })]), old)).toHaveLength(1);
});
