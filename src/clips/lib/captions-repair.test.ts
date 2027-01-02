import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { brokenStretch, brokenWords } from "./caption-broken";
import { groupWords } from "./caption-cards";
import { hearAgain, heardIsBetter } from "./caption-hear";
import { mendedWords } from "./caption-mend";
import { glueNumbers, HARD_SPACE } from "./caption-numbers";
import { captionsReplaced } from "./captions-standing";
import { propose } from "./director";
import { skippedParts, withPart } from "./hear-skipped";
import { transcriptPathFor } from "./paths";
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

test("a word that the voice gave no time of its own stands in the captions all the same", () => {
    const line = "většina soli v moři pochází ze skal na pevnině";
    // The voice says "v moři" in one breath, so "moři" begins and ends with the end of "v".
    const said = speech(2, line, 0.5).map((fact) =>
        fact.kind === "word" && fact.text === "moři" ? { ...fact, fromSec: 3.5, toSec: 3.5 } : fact
    );
    const [captions] = of(propose({ facts: factsWith(said), context: contextWith() }), "acting-captions");
    const shown = (captions?.ops ?? []).flatMap((op) => (op.op === "text" ? [op.text] : []));
    expect(words(shown.join(" ").toLocaleLowerCase("cs").replaceAll("\n", " "))).toEqual(words(line));
});

test("heard words are taken when they say as much and break less", () => {
    const site = words("č se stalo j ho ky obraňoval");
    expect(heardIsBetter(site, words("co se stalo já ho taky obraňoval"))).toBe(true);
    expect(heardIsBetter(site, words("co se"))).toBe(false);
});

test("only the broken words of the site come from the model, and its invented ones do not", () => {
    const site = words(
        "Já js zelený policajt a právě taz nechápem č se stalo, aby si nedal k a ky obraňoval pasce. Já jsem byl"
    );
    const heard = words(
        "Já jsem zelený policáď a právě teraz nechám čo se stalo aby si nedal kvip a obráňoval pástce Já jsem byl"
    );
    expect(
        mendedWords(site, heard)
            ?.map((word) => word ?? "-")
            .join(" ")
    ).toBe(
        "Já jsem zelený policajt a právě teraz nechápem čo se stalo, aby si nedal - a - obraňoval pasce. Já jsem byl"
    );
    expect(mendedWords(words("Js tady, že?"), words("jo jsem tady že jsem"))).toEqual(["Jsem", "tady,", "že?"]);
    expect(mendedWords(site, words("úplně jiná řeč o něčem jiném než tamto všechno"))).toBeNull();
});

test("a part is skipped only where the site has words, and it replaces less than it says", () => {
    const everySecond = Array.from({ length: 50 }, (_, index) => index);
    const late = [{ text: "a hej", start: 24, end: 26 }];
    expect(skippedParts({ siteStarts: everySecond, heard: late, durationSec: 28 })).toEqual([{ from: 0, to: 26 }]);
    expect(skippedParts({ siteStarts: everySecond, heard: late, durationSec: 40 })).toEqual([
        { from: 0, to: 26 },
        { from: 26, to: 40 },
    ]);
    expect(skippedParts({ siteStarts: [25, 26, 27, 28], heard: late, durationSec: 28 })).toEqual([]);

    const part = { from: 10, to: 20 };
    const said = [{ text: "jedna dva tři", start: 1, end: 30 }];
    expect(withPart([{ text: "jedna", start: 12, end: 14 }], part, said)).toEqual([{ ...said[0], start: 11, end: 20 }]);
    expect(withPart([{ text: "jedna dva tři", start: 12, end: 14 }], part, said)[0]?.start).toBe(12);
});

test("a clip that is heard again hears the skipped start alone, and nothing of the work stays behind", async () => {
    const folder = mkdtempSync(join(tmpdir(), "clips-hear-"));
    const movie = join(folder, "movie.mp4");
    const line = (text: string, start: number, end: number) => ({ text, start, end });
    const save = (path: string, segments: unknown[]) => writeFileSync(path, SafeJSON.stringify({ segments }));
    save(transcriptPathFor(movie), [line("já js j č h ky ten zelený policajt", 0, 20), line("hej to je js", 24, 28)]);
    const asked: string[] = [];
    const cuts: unknown[] = [];

    const heard = await hearAgain({
        movie,
        durationSec: 28,
        language: "cs",
        cut: async (_movie, part) => cuts.push(part),
        run: async (args) => {
            asked.push(args[1]);
            const isWhole = args[1] === movie;
            const lines = isWhole
                ? [line("Hej, to je ono.", 24, 28)]
                : [line("Já jsem ten zelený policajt.", 0, 20), line("Hej, to je ono.", 24, 40)];
            save(args[args.indexOf("--output") + 1], lines);
            return { success: true };
        },
    });

    expect(heard).toMatchObject({ taken: "mended", siteBroken: 6, mended: 6 });
    expect(cuts).toEqual([{ from: 0, to: 28 }]);
    expect(asked).toHaveLength(2);
    const now = SafeJSON.parse(readFileSync(transcriptPathFor(movie), "utf8"), { strict: true });
    expect(now.text).toBe("já jsem ten zelený policajt hej to je");
    expect(now.segments.at(-1)).toEqual(line("hej to je", 24, 28));
    expect(asked.slice(1).some((sound) => existsSync(sound))).toBe(false);
});
