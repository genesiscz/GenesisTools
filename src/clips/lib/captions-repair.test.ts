import { expect, test } from "bun:test";
import { brokenStretch, brokenWords } from "./caption-broken";
import { groupWords } from "./caption-cards";
import { heardIsBetter } from "./caption-hear";
import { glueNumbers, HARD_SPACE } from "./caption-numbers";
import { captionsReplaced } from "./captions-standing";
import { propose } from "./director";
import { takenBy } from "./place-text";
import { contextWith, factsWith, heads, of, speech } from "./test-facts";

const words = (line: string) => line.split(" ");
const timed = (line: string) =>
    words(line).map((text, index) => ({ fromSec: index * 0.3, toSec: index * 0.3 + 0.25, text, z: 0 }));

test("words that lost letters are found, and whole Czech and Slovak words are not", () => {
    const broken = words("nechápem č se stalo a mikes j ho ky obraňoval a mže h js teba");
    expect(brokenWords(broken).map((index) => broken[index])).toEqual(["č", "j", "ky", "h", "js"]);
    const whole = words("k nám s tebou v lese z domu krk prst vlk hmm jo eh 5 km za 3 h TV a BJP, mhm brzy");
    expect(brokenWords(whole)).toEqual([]);
    expect(brokenWords(words("nedal k a vstoupil"))).toEqual([1]);
});

test("a stretch with more than three broken words out of sixty is too broken", () => {
    const fine = Array.from({ length: 55 }, () => "slovo");
    expect(brokenStretch([...fine, "j", "č", "h"])).toBeNull();
    expect(brokenStretch([...fine, "j", "č", "h", "js"])).toEqual({ broken: 4, of: 59 });
});

test("a number and its unit are one word and never split between two cards", () => {
    expect(glueNumbers("Hráli o 100 000 Kč a 5 % z 3 000 lidí")).toBe(
        `Hráli o 100${HARD_SPACE}000${HARD_SPACE}Kč a 5${HARD_SPACE}% z 3${HARD_SPACE}000${HARD_SPACE}lidí`
    );
    expect(glueNumbers("rok 2024, 100 lidem a 20 hodin")).toBe(`rok 2024, 100 lidem a 20${HARD_SPACE}hodin`);

    for (const most of [1, 2, 3]) {
        const groups = groupWords(timed("prohrál jsem 100 000 Kč, kamaráde"), { words: most, letters: 12 });
        const holding = groups.filter((group) => group.some((word) => word.text.includes("000")));
        expect(holding).toHaveLength(1);
        expect(holding[0]?.map((word) => word.text)).toContain(`100${HARD_SPACE}000${HARD_SPACE}Kč,`);
    }
});

test("captions that say the same words replace the ones that stand, and a title stays", () => {
    const note = (id: string, fromUs: number[] | undefined) => ({
        id,
        startUs: 0,
        endUs: 2_000_000,
        text: id,
        x: 0.5,
        y: 0.5,
        size: 0.08,
        style: "plate" as const,
        ...(fromUs ? { words: fromUs.map((at) => ({ fromUs: at, toUs: at + 100_000 })) } : {}),
    });
    const edit = { texts: [note("said", [0, 400_000]), note("title", undefined), note("later", [9_000_000])] };
    const ops = [
        {
            op: "text" as const,
            from: 0,
            to: 1,
            text: "a b",
            words: [
                { from: 0, to: 0.3 },
                { from: 0.4, to: 0.7 },
            ],
        },
    ];
    expect(captionsReplaced(edit, ops)).toEqual([{ op: "untext", id: "said" }]);
});

test("captions stay at one height while a face comes under them for a moment", () => {
    const said = speech(2, "tak kluci dneska to bude fakt velký průšvih kamaráde protože nikdo nevěděl co dělat", 0.5);
    const face = heads(0, 30, (sec) =>
        sec >= 5.8 && sec < 6.2
            ? { x: 0.42, y: 0.44, width: 0.16, height: 0.36 }
            : { x: 0.42, y: 0.2, width: 0.16, height: 0.3 }
    );
    const heights = (steady: boolean) => {
        const list = propose({
            facts: factsWith([...said, ...face]),
            context: contextWith(),
            chosen: (effect) => (effect === "acting-captions" ? [{ steady }] : []),
        });
        const [captions] = of(list, "acting-captions");
        const tops = takenBy(captions?.ops ?? []).map((text) => text.box.y);
        return Math.max(...tops) - Math.min(...tops);
    };

    expect(heights(true)).toBeLessThan(0.05);
    expect(heights(false)).toBeGreaterThan(0.2);
});

test("heard words are taken when they say as much and break less", () => {
    const site = words("č se stalo j ho ky obraňoval");
    expect(heardIsBetter(site, words("co se stalo já ho taky obraňoval"))).toBe(true);
    expect(heardIsBetter(site, words("co se"))).toBe(false);
});
