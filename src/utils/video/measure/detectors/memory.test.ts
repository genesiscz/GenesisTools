import { expect, test } from "bun:test";
import { gatherEvidence } from "../evidence";
import { runDetectors } from "../run";
import { DETECTORS } from ".";

/** How many phrases are found in what one speaker says. */
function found(text: string): number {
    const words = text.split(" ").map((one, i) => ({
        text: one,
        speaker: "A",
        fromSec: i * 0.4,
        toSec: i * 0.4 + 0.3,
        estimated: false,
    }));
    const turns = [{ speaker: "A", fromSec: 0, toSec: words.length * 0.4 }];
    const only = DETECTORS.filter(({ id }) => id === "memory");
    return runDetectors(only, gatherEvidence({ channels: [], words, turns }), ["speaker:A"]).readings.length;
}

test.each([
    ["I don't remember what he said.", 1],
    ["I do not really remember, and I can't recall the name.", 2],
    ["To si nepamatuju, nevzpomínám si.", 2],
    ["Nepamätám si to.", 1],
    ["I remember it very well.", 0],
    ["Pamatuju si to přesně.", 0],
    ["Do you remember the car?", 0],
    ["Don't you remember the car?", 0],
    ["My mother couldn't remember it.", 0],
    ["It's not that I don't remember.", 0],
    ["Call me before I forget.", 0],
    ["For the life of me, I cannot for the life of me recall it.", 1],
    ["Honestly, it slipped my mind.", 1],
    ["I can't be certain I remember the door.", 1],
    ["I was there and then my mind went blank.", 1],
    ["Nemůžu si teď na to vzpomenout.", 1],
    ["Já jsem to už dávno zapomněla.", 1],
    ["Kdybych zapomněl, tak mi to připomeň.", 0],
    ["Neviem si na to spomenúť.", 1],
    ["Keby som zabudol, pripomeň mi to.", 0],
])("%s: %i", (text, count) => {
    expect(found(text)).toBe(count);
});
