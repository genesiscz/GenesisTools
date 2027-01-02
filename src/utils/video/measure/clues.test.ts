import { expect, test } from "bun:test";
import { clueOf, cluesOf } from "./clues";
import { DETECTORS } from "./detectors";
import { gatherEvidence } from "./evidence";
import { runDetectors } from "./run";
import { SCIENCE_IDS } from "./science";

const words = "I don't remember the car but I remember the road well".split(" ").map((text, i) => ({
    text,
    speaker: "A",
    fromSec: i * 0.4,
    toSec: i * 0.4 + 0.3,
    estimated: false,
}));
const turns = [{ speaker: "A", fromSec: 0, toSec: 5 }];
const file = runDetectors(DETECTORS, gatherEvidence({ channels: [], words, turns }), ["speaker:A"]);

test("every card is in the list, with its sources and without an analysis too", () => {
    const plain = cluesOf(null);
    expect(new Set(plain.map(({ id }) => id))).toEqual(new Set(SCIENCE_IDS));
    expect(plain.every(({ sources }) => sources.length > 0)).toBe(true);
    expect(plain.some(({ state }) => state === "read")).toBe(false);
});

test("a clue says what was read and why another one was not", () => {
    const found = clueOf("memory-gaps", file);
    expect(found).toMatchObject({ state: "read", standOut: 0 });
    expect(found.rows.map(({ value }) => value)).toEqual(["1 time"]);
    expect(found.rules[0].say).toContain("nepamatuju si");

    const pitch = clueOf("pitch", file);
    expect(pitch).toMatchObject({ state: "missing", rows: [] });

    const fall = { ...file, ran: file.ran.filter(({ detector }) => detector !== "fall") };
    expect(clueOf("free-fall", fall).because).toBe("the last run did not look for it");
    expect(clueOf("free-fall").because).toBe("nothing was measured yet");
});

test("everyday causes stand in the middle of a sentence, so only a name has a large letter", () => {
    const large = cluesOf(null).flatMap(({ usualCauses }) => usualCauses.filter((cause) => /^[A-Z]/.test(cause)));
    expect(large).toEqual(["Czech and Slovak often drop the pronoun"]);
});
