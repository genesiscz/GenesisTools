import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUPERTONIC_MEDIA } from "@genesiscz/utils/ai/catalog/media/supertonic";
import type { MediaOffer } from "@genesiscz/utils/ai/catalog/media/types";
import { downloadAnswer } from "@genesiscz/utils/cli/person-yes";
import { out } from "@genesiscz/utils/logger";
import { htmlToText } from "@genesiscz/utils/markdown/html-to-text";
import { createCanvas } from "@napi-rs/canvas";
import { Command } from "commander";
import { registerStudioCommand } from "../../commands/studio";
import { hasYes, proofOf, videoNeeds } from "./check";
import { sourceNames } from "./cited";
import { openDoor } from "./door";
import { DRAWINGS, drawingNamed } from "./drawings";
import { countedTo } from "./drawings/cube";
import { checkSentence, faultsOf, numbersIn, sumOf } from "./evidence";
import { placeScenes, stretchesOf } from "./layout";
import { makeAgain, makeParts } from "./make";
import { billOf, type Until } from "./needs";
import { needRow } from "./overview";
import { readyToPaint } from "./paint/canvas";
import { creditsOf, madeByAiOf, postFaults, sourceLines } from "./post-rules";
import { maySay, proofKey } from "./proof";
import { SCIENCE } from "./science";
import { giveVerdict, OtherWords, pickTake, setScript } from "./script";
import { scriptKey } from "./script-key";
import { setSeries } from "./series";
import { panSideOf } from "./shots";
import { voicedStretch } from "./sound";
import { addFact, addSource, siteOf } from "./sources";
import { captionWords, unspoken, voiceNeed, withCuesApart, wordStarts, wordsKey } from "./spoken";
import { newVideo, readSeries, readVideo, StaleRevision, studioDir } from "./store";
import { fakeDoor, PAGE_ONE, PAGE_TWO, sentence, VOICE_ROW, videoWith, yesTo } from "./test-video";
import type { Fact, See, StudioScene, StudioVideo } from "./types";
import { voiceNameFor } from "./voice-model";

let home: string;
const before = process.env.GENESIS_TOOLS_HOME;

beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "studio-"));
    process.env.GENESIS_TOOLS_HOME = home;
});

afterAll(() => {
    if (before === undefined) {
        delete process.env.GENESIS_TOOLS_HOME;
    } else {
        process.env.GENESIS_TOOLS_HOME = before;
    }

    rmSync(home, { recursive: true, force: true });
});

const signal = new AbortController().signal;

describe("what code can see in a sentence", () => {
    const texts: Record<string, string> = { one: htmlToText(PAGE_ONE), two: htmlToText(PAGE_TWO) };
    const source = (id: string, site: string): StudioVideo["sources"][number] => ({
        id,
        url: `https://${site}`,
        title: id,
        site,
        sha: id,
        readAt: "",
    });
    const sources = [source("one", "one.test"), source("two", "two.test")];
    const facts: Fact[] = [
        { id: "weight", says: "", source: "one", quote: "That is about 500,000 kilograms or 1.1 million pounds" },
        {
            id: "fall",
            says: "",
            source: "two",
            quote: "The average cloud droplet has a terminal fall velocity of 1.3 cm per second in still air.",
        },
        {
            id: "invented",
            says: "",
            source: "two",
            quote: "A typical droplet needs about 24 hours to reach the ground.",
        },
        {
            id: "light",
            says: "",
            source: "one",
            quote: "Clouds float on air because the moist air in clouds is less dense than dry air",
        },
    ];
    const whys = (
        say: string,
        part: string | null,
        used: string[] = [],
        more: Partial<StudioScene["claims"][number]> = {},
        isHook = false
    ) =>
        faultsOf({
            scene: { say, claims: part ? [{ part, kind: "fact", facts: used, sum: null, ...more }] : [] },
            isHook,
            series: SCIENCE,
            facts,
            sources,
            text: (sha) => texts[sha] ?? "",
        }).map((fault) => fault.why);

    test("a true sentence passes, also with a sum and without a claim", () => {
        expect(
            whys("This cloud holds 500 tonnes of water.", "500 tonnes of water", ["weight"], {
                sum: "500000 / 1000 = 500",
            })
        ).toEqual([]);
        expect(
            whys("One droplet falls 1.3 centimetres in a second.", "falls 1.3 centimetres in a second", ["fall"])
        ).toEqual([]);
        expect(whys("So why does it stay up there?", null)).toEqual([]);
    });

    test("a wrong sum, a number without a claim, an invented quote and a word that is too strong are stopped", () => {
        expect(whys("It holds 900 tonnes.", "900 tonnes", ["weight"], { sum: "500000 / 1000 = 900" })).toContain(
            "The sum is wrong: 500000 / 1000 = 900"
        );
        expect(whys("It hangs there for 40 minutes.", null)).toEqual(["The number 40 stands in no claim"]);
        expect(whys("It needs a day.", "needs a day", ["invented"])[0]).toStartWith(
            "The quote of invented is not in the saved text"
        );
        expect(whys("Clouds never fall.", "Clouds never fall", ["fall"])).toEqual(['No quote is as strong as "never"']);
    });

    test("a cause and the first sentence need two sites", () => {
        expect(
            whys("It floats because it is lighter.", "floats because it is lighter", ["light"], { kind: "cause" })
        ).toEqual(["It needs 2 independent source(s) and has 1"]);
        expect(whys("It holds 500 tonnes.", "500 tonnes", ["weight"], { sum: "500000 / 1000 = 500" }, true)).toEqual([
            "It needs 2 independent source(s) and has 1",
        ]);
    });

    test("a true quote under another subject passes, so a yes of somebody who reads is a must", () => {
        expect(
            whys("Rain falls at 1.3 centimetres in a second.", "Rain falls at 1.3 centimetres in a second", ["fall"])
        ).toEqual([]);
    });

    /** One sentence with one quote from one page. */
    const against = (page: string, quote: string, say: string, language = "en", more: Partial<StudioScene> = {}) =>
        checkSentence({
            scene: { say, claims: [{ part: say, kind: "fact", facts: ["f"], sum: null }], ...more },
            isHook: false,
            series: { ...SCIENCE, language },
            facts: [{ id: "f", says: "", source: "one", quote }],
            sources,
            text: () => htmlToText(page),
        });

    test.each([
        ["en", "A cloud weighs five hundred tonnes.", "A cloud weighs nine hundred tonnes.", "the number 900"],
        ["en", "A cloud weighs five tonnes in all.", "A cloud weighs fifty tonnes.", "the number 50"],
        ["en", "A cloud weighs 500 kilograms.", "A cloud weighs 500 tonnes.", "The unit of 500"],
        ["en", "The mill gives 5 mW of power.", "The mill gives 5 MW.", "The unit of 5"],
        ["en", "One cloud holds 10<sup>9</sup> droplets.", "One cloud holds 109 droplets.", "the number 109"],
        ["en", "The tower is 10<sup>2</sup> m high.", "The tower is 102 m high.", "the number 102"],
        ["en", "It takes more than 10 hours to fall.", "It takes less than 10 hours to fall.", "turns"],
        ["en", "A cloud holds 500 tonnes of water.", "A cloud does not hold 500 tonnes of water.", 'says "not"'],
        [
            "en",
            "A cloud does not hold 500 tonnes of water.",
            "A cloud holds 500 tonnes of water.",
            'The page says "not"',
        ],
        ["cs", "Mrak váží asi pět set tun vody.", "Mrak váží devět set tun vody.", "the number 900"],
        ["cs", "Mrak váží asi 500 kilogramů vody.", "Mrak váží 500 tun vody.", "The unit of 500"],
        ["cs", "Mrak váží asi 500 tun vody.", "Mrak neváží 500 tun vody.", 'says "neváží"'],
        ["cs", "Kapka padá víc než 10 hodin.", "Kapka padá méně než 10 hodin.", "turns"],
    ])("%s: the page says %p, and %p is stopped", (language, page, say, why) => {
        const { faults, seen } = against(`<p>${page}</p>`, htmlToText(page), say, language);
        expect(faults.map((fault) => fault.why).join()).toContain(why);
        expect(seen).toBe("nothing");
    });

    test("what stands around a quote counts: a myth, and a page that takes it back", () => {
        const quote = "a cloud weighs 500 tonnes";
        const why = (page: string) =>
            against(page, quote, "A cloud weighs 500 tonnes.").faults.map((fault) => fault.why);
        expect(why("<p>It is a myth that a cloud weighs 500 tonnes.</p>")).toEqual([expect.stringContaining('"myth"')]);
        expect(why("<p>We were wrong. So a cloud weighs 500 tonnes.</p>")).toEqual([
            expect.stringContaining('"wrong"'),
        ]);
        expect(why("<p>Today we know that a cloud weighs 500 tonnes.</p>")).toEqual([]);
    });

    test("only what code has compared in full is seen in words; the rest is for a reader", () => {
        const page = "A cloud weighs about 500,000 kilograms.";
        const seen = (say: string, language = "en", quoted = page) => {
            const answer = against(`<p>${quoted}</p>`, quoted, say, language);
            expect(answer.faults).toEqual([]);
            return answer.seen;
        };
        expect(seen("A cloud weighs 500 tonnes.")).toBe("words");
        expect(seen("Mrak váží pět set tun.", "cs", "Mrak váží asi 500 tun.")).toBe("words");
        // One cloud and all clouds together are two things.
        expect(seen("Clouds weigh about 500 tonnes.")).toBe("numbers");
        expect(seen("Mrak váží pět set tun.", "cs", "Mrak váží asi 500 tun vody.")).toBe("numbers");
        expect(seen("A mountain weighs about 500 tonnes.")).toBe("numbers");
        expect(seen("Cats eat dogs.", "en", "In winter dogs eat cats.")).toBe("nothing");
        expect(seen("Žirafa váží 6 t a slon 1 t.", "cs", "Slon váží 6 t a žirafa 1 t.")).toBe("numbers");
        expect(seen("Ten people have seen it.", "en", "One in ten people has seen it.")).toBe("numbers");
        expect(seen("Mrak váží 500 tun.", "cs")).toBe("numbers");
        expect(seen("A cloud is heavy.", "en", "A cloud weighs more than a house.")).toBe("nothing");
        expect(against("", "", "So why does it stay up?", "en", { claims: [] }).seen).toBe("nothing");
    });

    test("the voice says the number that is written", () => {
        const why = (say: string, sayAs: string, language = "en") =>
            against("", "", say, language, { sayAs, claims: [] }).faults.map((fault) => fault.why);
        expect(why("It weighs 500 t.", "It weighs five thousand tonnes.")).toContain(
            "The voice says another number: 500 t is written, and it says five thousand tonnes"
        );
        const voice = (faults: string[]) => faults.filter((text) => text.startsWith("The voice"));
        expect(voice(why("It weighs 500 t.", "It weighs five hundred tonnes."))).toEqual([]);
        expect(voice(why("In 2024 it fell.", "In twenty twenty-four it fell."))).toEqual([]);
        expect(voice(why("Klesne o 1,3 cm.", "Klesne o jednu celou tři desetiny centimetru.", "cs"))).toEqual([]);
        expect(voice(why("Tlak je 93krát větší.", "Tlak je devadesát třikrát větší.", "cs"))).toEqual([]);
    });

    test("a strong word is a whole word, also with letters that ASCII does not know", () => {
        const strong = (say: string) => against("", "", say, "cs", { claims: [] }).faults.map((fault) => fault.why);
        expect(strong("Jenže mrak nespadne.")).toEqual([]);
        expect(strong("Jen mrak nespadne.")).toEqual(['"Jen" is a strong word and stands in no claim']);
        expect(strong("Všechny mraky váží.")).toEqual(['"Všechny" is a strong word and stands in no claim']);
    });

    test("a number in a picture stands in the sentence, on a page or somewhere else in the video", () => {
        const page = "<p>A cloud weighs about 500,000 kilograms.</p>";
        const picture = (values: Record<string, string | number>) => {
            const see = { from: "drawing" as const, drawing: "counter", values };
            const shots = [{ id: "a", fromWord: 0, see }];
            return against(page, htmlToText(page), "A cloud weighs 500 tonnes.", "en", { shots }).faults;
        };
        expect(picture({ to: 500, unit: "t", wide: "1 km" })).toEqual([]);
        expect(picture({ to: 5000, unit: "kg" }).map((fault) => fault.why)).toEqual([
            "The picture shows 5,000 kg, and no sentence and no page of this video says that",
        ]);
    });

    test("one yes is for one text and its pictures: units keep their case, and 10² is not 102", () => {
        const key = (say: string, values = {}) =>
            proofKey({
                scene: {
                    ...sentence("s1", say),
                    shots: [{ id: "a", fromWord: 0, see: { from: "drawing", drawing: "counter", values } }],
                },
                facts: [],
            });
        const to = { to: 5 };
        expect(key("It gives 5 MW.", to)).not.toBe(key("It gives 5 mW.", to));
        expect(key("It is 10² m high.", to)).not.toBe(key("It is 102 m high.", to));
        expect(key("It is “5” m.", to)).toBe(key('It is "5"  m.', to));
        expect(key("It is 5 m.", { to: 6 })).not.toBe(key("It is 5 m.", to));
        // Where the face stands tells a viewer nothing.
        expect(key("It is 5 m.", { to: 5, lands: 0.3, ground: "pop" })).toBe(key("It is 5 m.", to));
    });

    test("numbers of both languages are read as values", () => {
        expect(numbersIn("500,000 and 1.3", "en")).toEqual([500_000, 1.3]);
        expect(numbersIn("500 000 a 1,3", "cs")).toEqual([500_000, 1.3]);
        expect(sumOf("500000 / 1000 = 500")).toEqual({ inputs: [500_000, 1000], result: 500 });
    });

    test("a yes ends with a new word, another spoken form or another quote, and a judge has to show what he read", () => {
        const scene = sentence("s1", "It holds 500 tonnes.", {
            claims: [{ part: "500 tonnes", kind: "fact", facts: ["weight"], sum: null }],
        });
        const with_ = (by: "judge" | "person", quote: string | null, holds = true) => ({
            scene,
            facts,
            verdict: { key: proofKey({ scene, facts }), by, holds, quote },
        });
        const person = with_("person", null);
        const says = (more: Partial<StudioScene>) => maySay({ ...person, scene: { ...scene, ...more }, before: "pay" });
        expect(maySay({ ...person, before: "post" })).toBe(true);
        expect(maySay({ ...with_("person", null, false), before: "pay" })).toBe(false);
        expect(says({ say: "It holds 600 tonnes." })).toBe(false);
        expect(says({ sayAs: "It holds five thousand tonnes." })).toBe(false);
        expect(says({ spoken: { path: "me.wav", sha: "x", of: "y", by: "person" } })).toBe(false);
        // Another picture under the same id, a page that says something else, a sentence beside it that is gone.
        expect(maySay({ ...person, files: ["other"], before: "post" })).toBe(false);
        expect(maySay({ ...person, passages: { weight: "It is a lie." }, before: "post" })).toBe(false);
        expect(maySay({ ...person, beside: ["after: But it is wrong."], before: "post" })).toBe(false);
        const other = facts.map((fact) =>
            fact.id === "weight" ? { ...fact, quote: "Clouds are pretty things to look at." } : fact
        );
        expect(maySay({ ...person, facts: other, before: "pay" })).toBe(false);
        const judge = { ...with_("judge", "about 500,000 kilograms"), texts: Object.values(texts) };
        expect(maySay({ ...judge, before: "pay" })).toBe(true);
        expect(maySay({ ...judge, before: "post" })).toBe(false);
        const sure = { ...with_("judge", "I am sure of it myself"), texts: Object.values(texts) };
        expect(maySay({ ...sure, before: "pay" })).toBe(false);
    });
});

describe("what is read and what is heard", () => {
    const heard = [
        ["Mrak", 0],
        ["váží", 0.309],
        ["pět", 0.738],
        ["set", 1.018],
        ["tun.", 1.287],
        ["Proč", 1.791],
        ["nespadne?", 2.14],
    ].map(([word, start], index, all) => ({
        word: String(word),
        start: Number(start),
        end: Number(all[index + 1]?.[1] ?? 2.9),
    }));

    test("written digits are one word with the exact time of the spoken ones", () => {
        expect(
            captionWords("Mrak váží 500 t. Proč nespadne?", heard).map(({ word, start, end }) => [word, start, end])
        ).toEqual([
            ["Mrak", 0, 0.309],
            ["váží", 0.309, 0.738],
            ["500 t.", 0.738, 1.791],
            ["Proč", 1.791, 2.14],
            ["nespadne?", 2.14, 2.9],
        ]);
        expect(captionWords("– Mrak váží", heard.slice(0, 2)).map(({ word }) => word)).toEqual(["– Mrak", "váží"]);
        expect(captionWords("Mrak – váží", heard.slice(0, 2)).map(({ word }) => word)).toEqual(["Mrak –", "váží"]);
    });

    test("a shot can begin at any written word", () => {
        expect(wordStarts("Mrak váží 500 t. Proč nespadne?", heard).map((start) => Math.round(start * 1000))).toEqual([
            0, 309, 738, 1265, 1791, 2140,
        ]);
    });

    test("digits, formulas and units have to be written as they are spoken", () => {
        expect(unspoken("Mrak váží 500 t.")).toEqual(["500", "t"]);
        expect(unspoken("Voda je H2O a má 100 °C")).toEqual(["H2O", "100", "°C"]);
        expect(unspoken("Mrak váží pět set tun, a t-shirt nic.")).toEqual([]);
        expect(unspoken("So why doesn't it fall? It isn’t heavy.")).toEqual([]);
    });

    test("an own recording speaks only the words that it was made for", () => {
        const spoken = { path: "me.wav", sha: "x", of: wordsKey("It holds water."), by: "person" as const };
        expect(voiceNeed(sentence("s1", "It holds water.", { spoken })).is).toBe("own");
        expect(voiceNeed(sentence("s1", "It holds snow.", { spoken })).is).toBe("own-is-old");
    });

    test("the quiet around a voice is left out", () => {
        const samples = Float32Array.from({ length: 1000 }, (_, index) => (index >= 300 && index < 700 ? 0.5 : 0.001));
        expect(voicedStretch(samples, 1000)).toEqual({ fromSec: 0.26, toSec: 0.739 });
        expect(() => voicedStretch(new Float32Array(10), 1000)).toThrow("Nobody speaks");
    });
});

describe("where a sentence stands", () => {
    const scene = (id: string, seconds: number) => ({ id, seconds, words: [], shots: [{ id: "a", atSec: 0 }] });
    const first = placeScenes([scene("s1", 3.4), scene("s2", 3.4), scene("s3", 3.4)]).map((item) => ({
        ...item,
        say: item.id,
    }));
    const moved = (change: number) => {
        const next = placeScenes([scene("s1", 3.4), scene("s2", 3.4 + change), scene("s3", 3.4)], first).map(
            (item) => ({ ...item, say: item.id })
        );
        return stretchesOf(first, next).filter(({ was, now }) => was && now && was[0] !== now[0]).length;
    };

    test("a new voice that fits keeps the place of its sentence, and nothing moves", () => {
        expect([-0.3, 0.1].map(moved)).toEqual([0, 0]);
        expect([-0.7, 0.4, 1.1].map(moved)).toEqual([1, 1, 1]);
    });

    test("every shot stands on whole frames, and one that would flash is refused", () => {
        const [placed] = placeScenes([
            {
                id: "s1",
                seconds: 3,
                words: [],
                shots: [
                    { id: "a", atSec: 0 },
                    { id: "b", atSec: 1.21 },
                ],
            },
        ]);
        expect(placed?.shots.map(({ fromFrame, frames }) => [fromFrame, frames])).toEqual([
            [0, 36],
            [36, 75],
        ]);
        expect(() =>
            placeScenes([
                {
                    id: "s1",
                    seconds: 3,
                    words: [],
                    shots: [
                        { id: "a", atSec: 0 },
                        { id: "b", atSec: 0.1 },
                    ],
                },
            ])
        ).toThrow("would show for less");
    });
});

describe("what a video needs", () => {
    test("no part is ordered for a voice whose model is not on this Mac, and a video in Czech keeps that voice", async () => {
        const { id, revision } = await newVideo({ series: "science", question: "Which voice?" });
        const { verdict: _verdict, ...scene } = sentence("s1", "One cloud.");
        const voice = { accountId: "this-mac", provider: "supertonic", model: "supertonic-3", name: "M1" };
        await setScript({ videoId: id, revision, change: { scenes: [scene], voice } });
        const real = await openDoor();
        const absent = real.missing(voice);
        expect(absent?.inTerminal).toMatch(/Supertonic 3 is not on this Mac yet. It is 380.*voice-model/);
        expect(absent?.say).not.toContain("voice-model");
        expect(real.missing(SCIENCE.voice)).toBeNull();

        const door = fakeDoor(join(home, "absent"), real.offers);
        door.missing = real.missing;
        const { needs, made } = await makeParts({ videoId: id, until: "voice", door, signal });
        expect([made, door.asked]).toEqual([[], []]);
        expect(needs.map(({ state, why }) => [state, why])).toEqual([["asks", absent?.say ?? null]]);
        expect(needs.map((need) => needRow(need).waitsForModel)).toEqual([true]);
        await expect(
            makeAgain({ videoId: id, scene: "s1", part: "voice", until: "voice", door, signal })
        ).rejects.toThrow("not on this Mac yet");
        expect(voiceNameFor(voice, "cs")).toBe("M1");
        expect(voiceNameFor(SCIENCE.voice, "cs")).toBe("Zuzana");
        // German is refused before the video is saved, not when the first sentence is spoken.
        expect([voiceNameFor(voice, "de"), voiceNameFor(SCIENCE.voice, "de")]).toEqual([undefined, undefined]);

        const spoken = { path: "/tmp/me.wav", sha: "a", of: "other words", by: "person" as const };
        const old = { ...readVideo(id), scenes: [sentence("s1", "One cloud.", { spoken })] };
        const [own] = videoNeeds(old, door, "voice");
        expect(own?.why).toContain("speaks other words");
        expect([own?.waitsForModel, own?.inTerminal]).toEqual([undefined, undefined]);
    });

    test("a download needs a yes: an agent and a program give it with the flag only", () => {
        const answers = [
            downloadAnswer({ yes: false, isAgent: false, isTty: true }),
            downloadAnswer({ yes: false, isAgent: true, isTty: true }),
            downloadAnswer({ yes: false, isAgent: false, isTty: false }),
            downloadAnswer({ yes: true, isAgent: true, isTty: false }),
        ];
        expect(answers).toEqual(["ask", "refuse", "refuse", "load"]);
    });

    const states = (video: StudioVideo, door: ReturnType<typeof fakeDoor>, until: Until = "draft") =>
        videoNeeds(video, door, until).map(({ scene, part, state }) => `${scene}/${part} ${state}`);
    const maker = { accountId: "acc_paid", provider: "xai", model: "picture" };
    const offers: MediaOffer[] = [
        VOICE_ROW,
        {
            provider: "xai",
            model: "picture",
            kind: "image",
            title: "",
            shape: {},
            price: [{ per: "picture", usd: 0.02 }],
            readAt: "",
        },
    ];

    test("only the changed sentence is spoken again", async () => {
        const door = fakeDoor(join(home, "needs"));
        const before = videoWith([sentence("s1", "One cloud."), sentence("s2", "Two clouds.")]);
        expect(states(before, door)).toEqual(["s1/voice to-make", "s2/voice to-make"]);

        for (const need of videoNeeds(before, door, "voice")) {
            await door.make(need.wish, signal);
        }

        expect(states(before, door)).toEqual(["s1/voice have", "s2/voice have"]);
        expect(states(videoWith([sentence("s1", "One cloud."), sentence("s2", "Many clouds.")]), door)).toEqual([
            "s1/voice have",
            "s2/voice to-make",
        ]);
        expect(states(videoWith([sentence("s1", "It weighs 500 t.")]), door)).toEqual(["s1/voice write-as-spoken"]);
    });

    test("a cue is for the voice alone: no caption, no fault, no new yes, and a new take", async () => {
        const plain = sentence("s1", "It weighs 500 t.", { sayAs: "It weighs five hundred tonnes." });
        const cued = sentence("s1", "It weighs 500 t.", {
            sayAs: "[whisper] It weighs *five hundred* tonnes. [pause 2s]",
        });
        const door = fakeDoor(join(home, "cues"));
        expect(voiceNeed(cued)).toMatchObject({ is: "order", prompt: cued.sayAs });
        expect(states(videoWith([cued]), door)).toEqual(["s1/voice to-make"]);
        expect(proofKey({ scene: cued, facts: [] })).toBe(proofKey({ scene: plain, facts: [] }));
        expect(scriptKey(videoWith([cued]))).not.toBe(scriptKey(videoWith([plain])));
        const [seen, said] = [cued, plain].map((scene) =>
            checkSentence({ scene, isHook: false, series: SCIENCE, facts: [], sources: [], text: () => "" })
        );
        expect(seen).toEqual(said);

        // Whoever writes a cue into the captions means the voice.
        const { id, revision } = await newVideo({ series: "science", question: "A whispered one" });
        const { verdict: _verdict, ...scene } = sentence("s1", "[sad] One cloud.");
        await setScript({ videoId: id, revision, change: { scenes: [scene] } });
        expect(readVideo(id).scenes[0]).toMatchObject({ say: "One cloud.", sayAs: "[sad] One cloud." });

        // The voice has words of its own: they get the cue that the captions begin with, and no other one is lost in silence.
        const own = { say: "[whisper] It weighs 500 t.", sayAs: "It weighs five hundred tonnes." };
        expect(withCuesApart(own)).toEqual({
            say: "It weighs 500 t.",
            sayAs: "[whisper] It weighs five hundred tonnes.",
        });
        expect(withCuesApart({ ...own, sayAs: "It [whisper] weighs much." }).sayAs).toBe("It [whisper] weighs much.");
        expect(() => withCuesApart({ ...own, say: "It weighs [pause] 500 t." })).toThrow("Write the cue there");
    });

    test("a picked take that is too short for the sentence of now does not serve it", async () => {
        const see: See = { from: "motion", words: "a cloud", cast: [], action: "it moves" };
        const scene = sentence("s1", "One cloud.", { shots: [{ id: "a", fromWord: 0, see }] });
        const verdict = { key: proofKey({ scene, facts: [] }), by: "person", holds: true, quote: null } as const;
        const series = { ...SCIENCE, makers: { ...SCIENCE.makers, picture: maker, motionDraft: maker } };
        const video = (picked: Record<string, string>) => videoWith([{ ...scene, verdict, picked }], { series });
        const door = fakeDoor(join(home, "short"), [
            ...offers,
            { ...offers[1], kind: "video", price: [{ per: "second", usd: 0.03 }] } as MediaOffer,
        ]);
        const part = (name: string, picked: Record<string, string> = {}) => {
            const need = videoNeeds(video(picked), door, "draft").find((item) => item.part === name);

            if (!need) {
                throw new Error(`no part ${name}`);
            }

            return need;
        };
        await door.make(part("a/picture").wish, signal);
        const { wish } = part("a/motion");
        const short = await door.make(wish, signal);
        const long = await door.make({ ...wish, take: 2 }, signal);
        Object.assign(short.file ?? {}, { seconds: 0.1 });
        Object.assign(long.file ?? {}, { seconds: 30 });
        const served = part("a/motion", { "a/motion": short.id });

        expect([served.order?.id, served.takes]).toEqual([long.id, undefined]);
    });

    test("a paid picture waits for a yes to the sentence, and a movement for its picture", () => {
        const see: See = { from: "motion", words: "a cloud", cast: [], action: "it moves" };
        const scene = sentence("s1", "One cloud.", { shots: [{ id: "a", fromWord: 0, see }] });
        const video = (makers: Partial<StudioVideo["series"]["makers"]>, verdict: StudioScene["verdict"] = null) =>
            videoWith([{ ...scene, verdict }], { series: { ...SCIENCE, makers: { ...SCIENCE.makers, ...makers } } });
        const door = fakeDoor(join(home, "paid"), [
            ...offers,
            { ...offers[1], kind: "video", price: [{ per: "second", usd: 0.03 }] } as MediaOffer,
        ]);
        expect(states(video({}), door)).toContain("s1/a/picture no-maker");
        expect(states(video({ picture: maker }), door)).toContain("s1/a/picture claims-open");
        const said = { key: proofKey({ scene, facts: [] }), by: "person", holds: true, quote: null } as const;
        const allowed = video({ picture: maker, motionDraft: maker }, said);
        expect(states(allowed, door)).toEqual([
            "s1/voice to-make",
            "s1/a/picture to-make",
            "s1/a/motion waits-for-picture",
        ]);
        const bill = billOf(videoNeeds(allowed, door, "draft"));
        expect([bill.wishes.length, bill.maxUsd]).toEqual([1, 0.02]);
    });
});

describe("a video on the disk", () => {
    const pages: Record<string, string> = {
        "https://www.one.test/cloud": PAGE_ONE,
        "https://two.test/drops": PAGE_TWO,
    };
    const load = async (url: string) => ({ html: pages[url] ?? "", url });
    const keyOf = (video: StudioVideo) => proofKey(proofOf(video, video.scenes[0] as StudioScene));

    test("sources, facts, a script and a yes are saved, and an older revision is refused", async () => {
        const { id } = await newVideo({ series: "science", question: "Proč mrak nespadne?", language: "cs" });
        expect(id).toBe("proc-mrak-nespadne");
        expect(readVideo(id).series.voice.name).toBe("Zuzana");
        await addSource({ videoId: id, url: "https://www.one.test/cloud", load });
        await addSource({ videoId: id, url: "https://two.test/drops", load });
        expect(readVideo(id).sources.map(({ id: name, site, title }) => [name, site, title])).toEqual([
            ["s1", "one.test", "How heavy is a cloud?"],
            ["s2", "two.test", "Training page"],
        ]);
        await expect(
            addFact({ videoId: id, says: "x", source: "s1", quote: "That is about 900,000 kilograms" })
        ).rejects.toThrow('It says: "that is about 500,000 kilograms');
        const { fact } = await addFact({
            videoId: id,
            says: "500 t",
            source: "s1",
            quote: "That is about 500,000 kilograms",
        });
        expect(fact.id).toBe("f1");
        const { revision } = readVideo(id);
        const { verdict: _verdict, ...scene } = sentence("s1", "Mrak má 500 tun vody.", {
            sayAs: "Mrak má pět set tun vody.",
            claims: [{ part: "500 tun vody", kind: "fact", facts: ["f1"], sum: "500000 / 1000 = 500" }],
        });
        const saved = await setScript({ videoId: id, revision, change: { scenes: [scene] } });
        expect(saved.revision).toBe(revision + 1);
        await expect(setScript({ videoId: id, revision, change: { question: "Other?" } })).rejects.toBeInstanceOf(
            StaleRevision
        );
        await expect(
            giveVerdict({ videoId: id, scene: "s1", key: keyOf(saved), holds: true, by: "judge", quote: "I know it" })
        ).rejects.toThrow("has to quote the passage");
        const said = await yesTo(id, "s1");
        expect(said.scenes.map((item) => hasYes(said, item, "post"))).toEqual([true]);
        const kept = await setScript({
            videoId: id,
            revision: said.revision,
            change: { scenes: [{ ...scene, say: "Mrak má 500 tun sněhu." }] },
        });
        expect(kept.scenes.map((item) => hasYes(kept, item, "post"))).toEqual([false]);

        // He read the words of before, and an agent wrote others while he thought about them.
        const late = giveVerdict({ videoId: id, scene: "s1", key: keyOf(said), holds: true, by: "person" });
        await expect(late).rejects.toBeInstanceOf(OtherWords);
        expect(readVideo(id).scenes[0]?.verdict).toEqual(said.scenes[0]?.verdict ?? null);
    });

    test("a page that is gone or says something else ends the yes, stops the post and is not named under it", async () => {
        const say = { a: "That is about 500,000 kilograms of water in one cloud." };
        const rest = ` It goes on with more words, so that it is long enough to be a source.${" And on.".repeat(20)}`;
        const page = async (url: string) => ({ html: `<title>A page</title><p>${say.a}${rest}</p>`, url });
        const { id } = await newVideo({ series: "science", question: "Is it gone?" });
        const url = "https://one.test/a";
        await addSource({ videoId: id, url, load: page });
        const quote = "That is about 500,000 kilograms of water";
        await addFact({ videoId: id, says: "500 t", source: "s1", quote });
        const { verdict: _verdict, ...scene } = sentence("s1", "So why?");
        const second = {
            ...scene,
            id: "s2",
            say: "It holds 500 tonnes of water.",
            claims: [{ part: "500 tonnes of water", kind: "fact" as const, facts: ["f1"], sum: null }],
        };
        const { revision } = readVideo(id);
        await setScript({ videoId: id, revision, change: { scenes: [scene, second] } });
        const sayYes = async () => {
            await yesTo(id, "s1");
            await yesTo(id, "s2");
        };
        const state = () => {
            const video = readVideo(id);
            const post = postFaults(video, [{ ...VOICE_ROW, voice: { publish: true, why: "" } }]);
            return [hasYes(video, video.scenes[1] as StudioScene, "post"), post.length, sourceLines(video).length];
        };
        await sayYes();
        expect(state()).toEqual([true, 0, 1]);

        // Only what stands around the quote changed: the page still says it, and he has to read it again.
        say.a = "We were wrong. That is about 500,000 kilograms of water in one cloud.";
        await addSource({ videoId: id, url, load: page });
        expect(state()).toEqual([false, 1, 1]);
        say.a = "That is about 5,000 kilograms of water in one cloud.";
        await addSource({ videoId: id, url, load: page });
        // Also with a new yes: a sentence never names a page that does not say it.
        await sayYes();
        expect(state()).toEqual([true, 1, 0]);
        say.a = "That is about 500,000 kilograms of water in one cloud.";
        await addSource({ videoId: id, url, load: page });
        await sayYes();
        expect(state()).toEqual([true, 0, 1]);
        const [folder, away] = [studioDir(id, "sources"), studioDir(id, "sources-away")];
        renameSync(folder, away);
        expect(state()).toEqual([false, 2, 0]);
        renameSync(away, folder);
        expect(state()).toEqual([true, 0, 1]);
    });

    test("the last picture names the pages of the video, and nothing that somebody typed into it", async () => {
        const { id, revision } = await newVideo({ series: "science", question: "Who says it?" });
        const { verdict: _verdict, ...scene } = sentence("s1", "Look up.");
        const values = { title: "Look up.", label: "Sources", lines: ["NASA", "Nature, 2024"] };
        const card = { id: "a", fromWord: 0, see: { from: "drawing" as const, drawing: "source-line", values } };
        const claim = { part: "a cloud", kind: "fact" as const, facts: ["f1", "f2"], sum: null };
        await addSource({ videoId: id, url: "https://www.one.test/cloud", load });
        await addSource({ videoId: id, url: "https://two.test/drops", load });
        await addFact({ videoId: id, says: "", source: "s1", quote: "That is about 500,000 kilograms" });
        await addFact({
            videoId: id,
            says: "",
            source: "s2",
            quote: "From a low cloud it would take more than 10 hours",
        });
        const scenes = [
            { ...scene, say: "This is a cloud.", claims: [claim] },
            { ...scene, id: "s2", shots: [card] },
        ];
        const change = { scenes };
        const video = await setScript({ videoId: id, revision: revision + 4, change });
        expect(sourceNames(video)).toEqual(["one.test", "two.test"]);
        expect(drawingNamed("source-line").told(values)).toEqual({
            title: "Look up.",
            label: "Sources",
            picture: null,
        });
        const other = { ...video, facts: video.facts.map((fact) => ({ ...fact, source: "s1" })) };
        expect(sourceNames(other)).toEqual(["one.test"]);
        expect(scriptKey(other)).not.toBe(scriptKey(video));
        const many = Array.from({ length: 6 }, (_, at) => ({ ...video.sources[0], id: `s${at}`, site: `${at}.test` }));
        const facts = many.map(({ id: source }) => ({ id: source, says: "", source, quote: "" }));
        const wide = { scenes: [{ ...video.scenes[0], claims: [{ ...claim, facts: many.map(({ id: at }) => at) }] }] };
        expect(sourceNames({ ...wide, facts, sources: many } as StudioVideo)).toEqual([
            "0.test, 1.test",
            "2.test, 3.test",
            "4.test, 5.test",
        ]);
    });

    test("a script cannot bring its own yes, unknown values or a shot at a word that is not there", async () => {
        const { id, revision } = await newVideo({ series: "science", question: "A second one" });
        const { verdict: _verdict, ...scene } = sentence("s1", "One cloud.");
        const forged = { ...scene, verdict: { key: "x", by: "person", holds: true, quote: null } };
        const change = (scenes: unknown[]) =>
            setScript({ videoId: id, revision, change: { scenes } as Parameters<typeof setScript>[0]["change"] });
        await expect(change([forged])).rejects.toThrow("verdict");
        await expect(
            change([
                {
                    ...scene,
                    shots: [
                        { id: "a", fromWord: 0, see: { from: "drawing", drawing: "counter", values: { to: "many" } } },
                    ],
                },
            ])
        ).rejects.toThrow("s1/a: the drawing counter does not take these values: to");
        await expect(
            change([{ ...scene, shots: [scene.shots[0], { ...scene.shots[0], id: "b", fromWord: 7 }] }])
        ).rejects.toThrow("the sentence has 2 words");
        expect(readVideo(id).revision).toBe(revision);
    });

    test("another take is asked for as the next one", async () => {
        const { id, revision } = await newVideo({ series: "science", question: "A third one" });
        const { verdict: _verdict, ...scene } = sentence("s1", "One cloud.");
        await setScript({ videoId: id, revision, change: { scenes: [scene] } });
        const door = fakeDoor(join(home, "again"));
        expect((await makeParts({ videoId: id, until: "voice", door, signal })).made).toEqual(["s1/voice"]);
        expect((await makeParts({ videoId: id, until: "voice", door, signal })).made).toEqual([]);
        await makeAgain({ videoId: id, scene: "s1", part: "voice", until: "voice", door, signal });
        expect(door.asked.map(({ take }) => take)).toEqual([1, 2]);
        const [voice] = videoNeeds(readVideo(id), door, "voice").map(needRow);
        expect([voice?.take, voice?.takes?.map(({ take }) => take)]).toEqual([2, [1, 2]]);
        const older = voice?.takes?.[0]?.orderId ?? "";
        await pickTake({ videoId: id, scene: "s1", part: "voice", orderId: older });
        expect(videoNeeds(readVideo(id), door, "voice")[0]?.order?.id).toBe(older);
    });
});

describe("before a post", () => {
    const found = {
        id: "sky",
        kind: "picture",
        file: { path: "sky.jpg", sha: "s" },
        title: "Sky",
        author: "alice",
        archive: "Archive",
        page: "https://archive.test/sky",
        licence: "cc-by",
        licenceText: "CC BY 4.0",
        readAt: "",
        voices: [],
    } satisfies StudioVideo["found"][number];
    const byPerson = { by: "person" as const, holds: true, quote: null };
    const seen = sentence("s1", "One cloud.", {
        shots: [
            { id: "a", fromWord: 0, see: { from: "drawing", drawing: "counter", values: { to: 5, picture: "sky" } } },
        ],
    });
    const video = videoWith(
        [{ ...seen, verdict: { key: proofKey({ scene: seen, facts: [], files: ["s"] }), ...byPerson } }],
        { found: [found] }
    );

    test("a voice that may not be published stops it, and so does one without a row", () => {
        expect(postFaults(video, [VOICE_ROW]).map(({ message }) => message)).toEqual([
            "Not for a post. Speak the sentences yourself or choose another voice.",
        ]);
        expect(postFaults(video, [])[0]?.message).toStartWith("Nobody has written down what this voice allows.");
    });

    test("the duties of a voice stand in its row and have to stand in the post", () => {
        const row: MediaOffer = {
            ...VOICE_ROW,
            voice: { publish: true, why: "", credit: "Voice by a free engine.", sayMadeByAi: true },
        };
        expect(creditsOf(video, [row])).toEqual([
            "The voice is made by AI.",
            "Voice by a free engine.",
            "Sky by alice, CC BY 4.0, https://archive.test/sky",
        ]);
        const sky = "Sky by alice, CC BY 4.0, https://archive.test/sky";
        expect(postFaults(video, [row], `The voice is made by AI. ${sky}`).map(({ message }) => message)).toEqual([
            'The text of the post has to carry the line "Voice by a free engine."',
        ]);
        expect(madeByAiOf(video)).toEqual({ made: true, reason: `a generated voice (${SCIENCE.voice.name})` });
    });

    test("a post with a Supertonic voice has to say that the voice is made by AI, in its language", () => {
        const voice = { accountId: "this-mac", provider: "supertonic", model: "supertonic-3", name: "F1" };
        const spoken = { ...video, series: { ...SCIENCE, language: "cs", voice } };
        const sky = "Sky by alice, CC BY 4.0, https://archive.test/sky";
        const faults = (text: string) => postFaults(spoken, SUPERTONIC_MEDIA, text).map(({ message }) => message);
        expect(faults(sky)).toEqual(['The text of the post has to carry the line "Hlas vytvořila umělá inteligence."']);
        expect(faults(`Hlas vytvořila umělá inteligence. ${sky}`)).toEqual([]);
    });

    test("the voice of the movie counts, not a later choice, and a script that changed since has to be built again", () => {
        const built = {
            clipId: "studio-test",
            key: "",
            script: "",
            edit: "",
            editState: null,
            voices: [{ provider: "macos", model: "system", name: "Daniel" }],
            scenes: [{ id: "s1", fromUs: 0, toUs: 1, say: "One cloud." }],
        };
        const free: MediaOffer = { ...VOICE_ROW, provider: "free", voice: { publish: true, why: "" } };
        const series = { ...SCIENCE, voice: { ...SCIENCE.voice, provider: "free" } };
        const messages = (changed: StudioVideo) => postFaults(changed, [VOICE_ROW, free]).map(({ message }) => message);
        const old = "The script changed since the movie was built. Build it again.";
        const now = { ...video, series };
        expect(messages(now)).toEqual([]);
        expect(messages({ ...now, built })).toEqual([old, expect.stringContaining("Not for a post.")]);
        const fresh = { ...built, script: scriptKey(now), voices: [{ provider: "free", model: "system", name: "" }] };
        expect(messages({ ...now, built: fresh })).toEqual([]);
        // Every way in which the script can become another one than the movie, also the ones that no caption shows.
        const [scene] = video.scenes;
        const others: Partial<StudioScene>[] = [
            { say: "Two clouds." },
            { sayAs: "Two clouds." },
            { shots: [{ id: "a", fromWord: 0, see: { from: "drawing", drawing: "counter", values: { to: 6 } } }] },
        ];

        for (const other of others) {
            const changed = { ...now, scenes: [{ ...scene, ...other } as StudioScene], built: fresh };
            expect(messages(changed)).toContain(old);
        }

        expect(messages({ ...now, built: { ...fresh, script: null } })).toEqual([old]);
        const running = { key: "k", at: "", ownEdit: true };
        expect(messages({ ...now, built: fresh, building: running })).toEqual([expect.stringContaining("cut off")]);
    });

    test("a sentence without the yes of a person stops it", () => {
        expect(postFaults(videoWith([seen]), [VOICE_ROW])[0]?.message).toBe(
            "1 sentence still needs your yes beside the quotes"
        );
    });
});

test("two addresses of one publisher are one site", () => {
    expect(
        ["https://www.usgs.gov/a", "https://water.usgs.gov/b", "https://news.bbc.co.uk/c", "https://two.test"].map(
            siteOf
        )
    ).toEqual(["usgs.gov", "usgs.gov", "bbc.co.uk", "two.test"]);
});

describe("a drawing", () => {
    beforeAll(async () => void (await readyToPaint()));

    const picture = createCanvas(300, 200);
    picture.getContext("2d").fillRect(50, 50, 200, 100);
    const VALUES: Record<string, Record<string, unknown>> = {
        scene: { place: "sea", actors: [{ id: "a", is: "drop", at: "water" }] },
        counter: { to: 500, unit: "t", picture: "sky" },
        blocks: { count: 30, label: "elephants", picture: "sky" },
        drops: {},
        cube: { to: 100, unit: "million" },
        ruler: { way: 1.3 },
        arrows: { up: { size: 0.9, text: "warm air" }, down: { size: 0.3 } },
        journey: { hours: 10, label: "hours", picture: "sky" },
        "source-line": { title: "Look up.", label: "Sources", picture: "sky", riders: 3 },
        inside: { thing: "Earth", layers: [{ label: "crust" }, { label: "core" }] },
        path: { stops: [{ icon: "sea" }, { icon: "cloud" }, { icon: "rain" }] },
        "before-after": { before: { icon: "sea", label: "salty" }, after: { icon: "drop", label: "fresh" } },
        who: { items: [{ icon: "river" }, { icon: "rock" }, { icon: "salt" }] },
    };
    const painted = (id: string, at: number, values = VALUES[id]) => {
        const canvas = createCanvas(1080, 1920);
        const frame = {
            at,
            seconds: 3,
            width: 1080,
            height: 1920,
            colors: SCIENCE.look.colors,
            language: "en",
            picture: () => picture,
            sources: ["one.test"],
        };
        drawingNamed(id).draw(canvas.getContext("2d"), frame, values);
        return canvas;
    };
    const drawn = (id: string, at: number) => Bun.hash(painted(id, at).data()).toString(16);

    test("has values here, moves, and is the same picture at the same time", () => {
        for (const { id } of DRAWINGS) {
            const [start, middle] = [drawn(id, 0.1), drawn(id, 1.5)];
            expect(middle, id).not.toBe(start);
            expect(drawn(id, 1.5), id).toBe(middle);
        }
        // Every drawing is painted three times: a loaded Mac needed more than the usual 5 s for it.
    }, 20_000);

    test("the last words stay inside the picture while they swing in", () => {
        const values = VALUES["source-line"];
        const edges = (at: number, title: string) => {
            const context = painted("source-line", at, { ...values, title }).getContext("2d");
            return [0, 1076].map((x) => Bun.hash(context.getImageData(x, 600, 4, 400).data).toString(16));
        };

        // The swing is at its largest 0.25 s after the start.
        for (const at of [0.17, 0.21, 0.25, 0.29, 0.33]) {
            expect(edges(at, "Look up at the sky tonight."), `${at}`).toEqual(edges(at, ""));
        }
    }, 20_000);
});

test("a division by zero is no sum", () => {
    expect([sumOf("1 / 0 = 5"), sumOf("1 / 0 / 1 = 0"), sumOf("10 / 2 = 5")?.result]).toEqual([null, null, 5]);
});

test("the cube ends at its target, also one with places behind the point", () => {
    expect([countedTo(1.5, 1), countedTo(2.25, 1), countedTo(100, 0.555), countedTo(100, 1)]).toEqual([
        1.5, 2.25, 56, 100,
    ]);
});

test("a picture that pans never shows an empty edge", () => {
    for (const scaled of [1200, 1300, 2000]) {
        expect(panSideOf(scaled, 1080)).toBeLessThanOrEqual(Math.max(0, (scaled * 0.95 - 1080) / 2));
    }

    expect(panSideOf(2000, 1080)).toBe(324);
});

describe("a kind of video that is changed", () => {
    test("a language change keeps the title that was saved while the voice was looked up", async () => {
        await setSeries({ from: "science", title: "Twice" });
        await Promise.all([setSeries({ id: "twice", language: "cs" }), setSeries({ id: "twice", title: "Renamed" })]);
        const saved = readSeries("twice");

        expect([saved.title, saved.language, saved.voice.name]).toEqual(["Renamed", "cs", "Zuzana"]);
    });

    test("an empty licence is refused as any unknown one", async () => {
        await expect(setSeries({ id: "science", licences: [""] })).rejects.toThrow("at least one of these licences");
    });

    test("the rule of made pictures without a value says which values there are", async () => {
        const program = new Command().exitOverride();
        registerStudioCommand(program);
        const said = spyOn(out, "printlnErr").mockImplementation(() => {});

        try {
            await program.parseAsync(["studio", "series", "set", "science", "--made-pictures"], { from: "user" });
            expect(said.mock.calls.flat().join("\n")).toContain("allowed");
            expect(process.exitCode).toBe(1);
        } finally {
            process.exitCode = 0;
            said.mockRestore();
        }
    });
});
