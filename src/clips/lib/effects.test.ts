import { describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import { applyOp, outputDurationUs, wholeProject } from "@genesiscz/utils/recording-editor/project";
import { alignLevels, turnsOfOther } from "./align";
import { messagesOf } from "./chat-messages";
import { clipSchema } from "./clip";
import { type Built, ClipEffect } from "./clip-effect";
import { shapeOf } from "./clip-shape";
import { defineFact } from "./conditions";
import { propose } from "./director";
import { keptFor } from "./effect-fit";
import { chatPunchline, saidAround } from "./effects/chat-punchline";
import { chatStorm } from "./effects/chat-storm";
import { cutOut } from "./effects/cut-out";
import { freezeFrame, mayStop } from "./effects/freeze-frame";
import { headCenter } from "./effects/head-center";
import { instantReplay } from "./effects/instant-replay";
import { opensWide, zoomOn } from "./effects/punch-in";
import { silenceMeter } from "./effects/silence-meter";
import { threeHooks } from "./effects/three-hooks";
import { twoSides } from "./effects/two-sides";
import { placeBehind, wordBehind } from "./effects/word-behind";
import type { Box, Fact } from "./facts";
import { OWNERS_LOOK } from "./look";
import { matteSpans, steadyMatte } from "./matte";
import { clockOffset, type Pair } from "./pair";
import { overlap, takenBy } from "./place-text";
import type { Proposal } from "./proposals";
import { contextWith, factsWith, heads, of, SOURCE, speech } from "./test-facts";

const MOVIE = wholeProject({ video: "/tmp/a.mp4", durationUs: 30_000_000, ...SOURCE });
const editWith = (proposal: Proposal) =>
    proposal.ops.reduce((edit, op) => applyOp(edit, op, { audioFacts: { movieTracks: 1, mixedFrom: [] } }), MOVIE);
/** The head fills the height as it does in the finished picture; x does not matter for a text across the width. */
const over = (texts: ReturnType<typeof takenBy>, box: (sec: number) => Box) =>
    texts.filter((text) => {
        for (let sec = Math.max(0, text.fromSec); sec <= text.toSec; sec += 0.1) {
            const head = box(sec);

            if (overlap(text.box, { ...head, x: 0.3, width: 0.4 })) {
                return true;
            }
        }

        return false;
    });

describe("captions of the source", () => {
    const words = speech(2, "dneska konečně vyhrajeme celou tuhle partii kluci moji zlatí");
    const line = (atSec: number, text: string, y = 0.9): Fact => ({
        kind: "screen-text",
        atSec,
        text,
        box: { x: 0.35, y, width: 0.3, height: 0.05 },
    });
    const listOf = (...lines: Fact[]) => propose({ facts: factsWith([...words, ...lines]), context: contextWith() });

    test("text low in the picture that follows the voice leaves ours out and says why", () => {
        const list = listOf(line(2, "Dneska konecne"), line(3, "celou tuhle"), line(4, "kluci moji zlatí"));
        expect(of(list, "acting-captions")).toEqual([]);
        const [note] = of(list, "own-captions");
        expect(note.ops).toEqual([]);
        expect(note.reason).toContain("the picture has its own");
    });

    test("a menu that stands still, one word by chance and text at the top change nothing", () => {
        for (const lines of [
            [line(2, "Nastavení"), line(3, "Nastavení"), line(4, "Nastavení")],
            [line(2, "partii"), line(3, "partii"), line(4, "partii")],
            [line(2, "Dneska konečně", 0.1), line(3, "celou tuhle", 0.1), line(4, "kluci moji", 0.1)],
        ]) {
            const list = listOf(...lines);
            expect(of(list, "acting-captions")).toHaveLength(1);
            expect(of(list, "own-captions")).toEqual([]);
        }
    });
});

describe("a text never covers a head", () => {
    // He leans forward: the head comes down and grows until its chin is where the captions stand.
    const leaning = (sec: number): Box => {
        const near = Math.min(1, Math.max(0, (sec - 5) / 3));
        return { x: 0.42, y: 0.2 + 0.24 * near, width: 0.16, height: 0.3 + 0.06 * near };
    };
    const facts = factsWith([
        ...heads(0, 30, leaning),
        ...speech(
            1,
            "tak kluci dneska to konečně nějak dáme a potom uvidíme co bude dál protože tohle není možné",
            0.9
        ),
        { kind: "chat-spike", fromSec: 9, toSec: 13, people: 30, z: 8, sample: ["to snad nemyslíš vážně?"] },
    ]);

    test("captions keep off the chin while the head moves", () => {
        const [captions] = of(propose({ facts, context: contextWith() }), "acting-captions");
        const texts = takenBy(captions.ops);
        expect(texts.length).toBeGreaterThan(3);
        expect(over(texts, leaning)).toEqual([]);
    });

    test("a chat message keeps off the head and off the captions", () => {
        // A style with large letters would leave no room for both above a head that comes down so far.
        const small = (effect: string) => (effect === "acting-captions" ? [{ style: "clear", size: 0.8 }] : []);
        const list = propose({ facts, context: contextWith(), chosen: small });
        const chat = takenBy(of(list, "chat-punchline")[0].ops);
        expect(chat).toHaveLength(1);
        expect(over(chat, leaning)).toEqual([]);
        const captions = takenBy(of(list, "acting-captions")[0].ops);
        const both = captions.filter((item) => item.fromSec < chat[0].toSec && chat[0].fromSec < item.toSec);
        expect(both.some((item) => overlap(item.box, chat[0].box))).toBe(false);
    });

    test("a face of somebody in a call keeps chat away, and spoken words stay", () => {
        const window: Box = { x: 0.739, y: 0, width: 0.261, height: 0.314 };
        const crowd = heads(0, 30, () => ({ x: 0, y: 0, width: 1, height: 1 })).flatMap((fact): Fact[] =>
            fact.kind === "head" ? [{ kind: "other-face", atSec: fact.atSec, box: fact.box }] : []
        );
        const call = factsWith([
            ...facts.facts.filter((fact) => fact.kind !== "head"),
            { kind: "webcam-box", fromSec: 0, toSec: 30, box: window, score: 1 },
            ...heads(0, 30, () => ({ x: 0.83, y: 0.1, width: 0.07, height: 0.13 })),
            ...crowd,
        ]);
        const list = propose({ facts: call, context: contextWith() });
        expect(of(list, "acting-captions")).toHaveLength(1);
        const game = takenBy(of(list, "chat-punchline").flatMap((item) => item.ops)).filter((text) => text.box.y > 0.4);
        expect(game).toEqual([]);
    });
    test("with no room left the text is left out", () => {
        const wall = () => ({ x: 0.2, y: 0, width: 0.6, height: 1 });
        const full = factsWith([...facts.facts.filter((fact) => fact.kind !== "head"), ...heads(0, 30, wall)]);
        const list = propose({ facts: full, context: contextWith(), look: { ...OWNERS_LOOK, layout: "face" } });
        expect(of(list, "acting-captions")).toEqual([]);
        expect(of(list, "chat-punchline")).toEqual([]);
    });
});

describe("chat storm", () => {
    const head = { x: 0.42, y: 0.25, width: 0.16, height: 0.35 };
    const messages = Array.from({ length: 40 }, (_, index) => ({
        atSec: 10 + index * 0.1,
        text: ["KEKW", "to ne", "@alice co to je", "karel měl pravdu", "já nemůžu", `číslo ${index}`][index % 6],
    }));
    const spike: Fact = { kind: "chat-spike", fromSec: 4, toSec: 9, people: 30, z: 8, sample: [], messages };
    const facts = factsWith([...heads(0, 30, () => head), spike]);
    const context = contextWith({
        viewers: new Set(["alice", "karel"]),
        layout: [{ kind: "head", fromSec: 0, toSec: 30 }],
        // A picture full of flying text is not calm, so the normal mode does not have it.
        look: { ...contextWith().look, mode: "wild" },
    });

    test("real messages at their own time, few enough, off the face and without names", () => {
        const [storm] = chatStorm.propose(facts, context);
        const texts = takenBy(storm.ops);
        const written = new Set(messages.map((message) => message.atSec.toFixed(3)));
        expect(texts.length).toBeGreaterThanOrEqual(7);
        expect(texts.every((text) => written.has(text.fromSec.toFixed(3)))).toBe(true);

        for (const { fromSec } of texts) {
            expect(texts.filter((text) => text.fromSec <= fromSec && text.toSec > fromSec).length).toBeLessThanOrEqual(
                7
            );
        }

        // 9:16 of a 16:9 picture shows 0.316 of its width, and the camera keeps this head in the middle.
        const face = { x: 0.5 - 0.08 / 0.316, y: head.y, width: 0.16 / 0.316, height: head.height };
        expect(texts.filter((text) => overlap(text.box, face))).toEqual([]);
        expect(SafeJSON.stringify(storm)).not.toMatch(/alice|karel|@/i);
        const pairs = texts.flatMap((a, i) => texts.slice(i + 1).map((b) => [a, b] as const));
        expect(pairs.some(([a, b]) => a.fromSec < b.toSec && b.fromSec < a.toSec && overlap(a.box, b.box))).toBe(false);
    });

    test("a long run of letters is left out instead of drawn too small for the editor", () => {
        const wall = { atSec: 10.05, text: "XDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD" };
        const [storm] = chatStorm.propose(
            factsWith([...heads(0, 30, () => head), { ...spike, messages: [wall, ...messages] }]),
            context
        );
        expect(storm.ops.every((op) => op.op !== "text" || (op.size ?? 1) >= 0.03)).toBe(true);
        expect(SafeJSON.stringify(storm)).not.toContain("XDDDDDDDD");
        expect(() => editWith(storm)).not.toThrow();
    });

    test("one laugh in many lengths is one joke, so it cannot fill the picture", () => {
        const laughs = Array.from({ length: 30 }, (_, index) => ({
            atSec: 10 + index * 0.1,
            text: `X${"D".repeat((index % 9) + 2)}`,
        }));
        const others = ["to ne", "karel to má", "já nemůžu", "to je mazec", "co to bylo", "ty jo", "konec", "wow"].map(
            (text, index) => ({ atSec: 10.05 + index * 0.1, text })
        );
        const lines = [...laughs, ...others].sort((a, b) => a.atSec - b.atSec);
        const [storm] = chatStorm.propose(
            factsWith([...heads(0, 30, () => head), { ...spike, messages: lines }]),
            context
        );
        const shown = storm.ops.flatMap((op) => (op.op === "text" && /^X?D+$/i.test(op.text) ? [op] : []));
        expect(shown.length).toBeGreaterThan(0);

        for (const op of shown) {
            const live = shown.filter(
                (other) => Number(other.from) <= Number(op.from) && Number(other.to) > Number(op.from)
            );
            expect(live.length).toBeLessThanOrEqual(2);
        }
    });

    test("without the times of the messages there is no storm", () => {
        const plain: Fact = { ...spike, messages: undefined, sample: messages.map((message) => message.text) };
        expect(chatStorm.propose(factsWith([plain]), context)).toEqual([]);
    });

    test("a message goes back to the time it was written, and one after the clip is left out", () => {
        const events = [
            { atSec: 104, text: "b" },
            { atSec: 100, text: "a" },
            { atSec: 126, text: "late" },
        ];
        expect(messagesOf(events, 100, 130)).toEqual([
            { atSec: 6, text: "a" },
            { atSec: 10, text: "b" },
        ]);
    });
});

describe("three hooks", () => {
    const facts = factsWith([
        ...speech(0, "Tohle je úplně normální začátek.", 0.5),
        ...speech(12, "To není možné.", 0.4),
        { kind: "loudness", atSec: 20, z: 5 },
        { kind: "loudness", atSec: 1, z: 9 },
        {
            kind: "chat-spike",
            fromSec: 24,
            toSec: 27,
            people: 20,
            z: 5,
            sample: ["KEKW"],
            messages: [
                { atSec: 29, text: "KEKW" },
                { atSec: 29.5, text: "KEKW" },
            ],
        },
    ]);

    test("the loudest, the most laughed at and the shortest sentence, never what the clip starts with", () => {
        const [hooks] = threeHooks.propose(facts, contextWith());
        const starts = hooks.variants?.map((item) => [item.id, item.ops[0].op === "speed" ? item.ops[0].from : null]);
        expect(starts).toEqual([
            ["loudest", 18.8],
            ["laughs", 21.8],
            ["sentence", 11.95],
        ]);
        expect(hooks).toMatchObject({ size: "star", variant: "loudest" });
        expect(hooks.ops).toEqual(hooks.variants?.[0].ops ?? []);
    });

    test("each version only adds its first seconds", () => {
        const [hooks] = threeHooks.propose(facts, contextWith());

        for (const { ops } of hooks.variants ?? []) {
            const edit = editWith({ ...hooks, ops });
            const added = (edit.clips[0].toUs - edit.clips[0].fromUs) / 1e6;
            expect(added).toBeLessThanOrEqual(3);
            expect(outputDurationUs(edit) / 1e6).toBeCloseTo(30 + added, 3);
            expect(edit.clips[1].fromUs).toBe(0);
        }
    });

    test("one strong moment alone is no choice", () => {
        expect(threeHooks.propose(factsWith([{ kind: "loudness", atSec: 20, z: 5 }]), contextWith())).toEqual([]);
    });
});

describe("freeze on the reaction", () => {
    const facts = factsWith([
        ...heads(0, 30, () => ({ x: 0.45, y: 0.25, width: 0.12, height: 0.22 })),
        ...speech(9, "on tam měl tracheotomii"),
        { kind: "loudness", atSec: 10.4, z: 5 },
        { kind: "sound", fromSec: 10.3, toSec: 11, label: "shout", score: 0.9 },
    ]);
    const context = contextWith({ layout: [{ kind: "head", fromSec: 0, toSec: 30 }] });

    test("one frame stands for 0.8 s with the word that caused the reaction", () => {
        const [freeze] = freezeFrame.propose(facts, context);
        expect(freeze.ops.find((op) => op.op === "text")).toMatchObject({ text: "TRACHEOTOMII" });
        const edit = editWith(freeze);
        const slow = edit.clips.filter((clip) => clip.speed < 1);
        expect(new Set(slow.map((clip) => `${clip.fromUs}-${clip.toUs}`)).size).toBe(1);
        expect(slow[0].toUs - slow[0].fromUs).toBeLessThan(16_700);
        expect(slow).toHaveLength(1);
        expect(freeze.ops.map((op) => op.op)).toEqual(["speed", "zoom", "text"]);
        const held = slow.reduce((sum, clip) => sum + (clip.toUs - clip.fromUs) / clip.speed, 0) / 1e6;
        expect(held).toBeCloseTo(0.8, 2);
        expect(outputDurationUs(edit) / 1e6).toBeCloseTo(30.8, 1);
    });

    test("without a word there is nothing to write, so nothing stops", () => {
        const silent = { ...facts, facts: facts.facts.filter((fact) => fact.kind !== "word") };
        expect(freezeFrame.propose(silent, context)).toEqual([]);
    });
});

describe("behind the person", () => {
    const whole = { x: 0, y: 0, width: 1, height: 1 };
    const face = { x: 0.46, y: 0.4, width: 0.08, height: 0.16 };
    const said = [...speech(9, "tak tohle je prostě KLAKSON kluci"), ...heads(0, 30, () => face)];
    const loud: Fact[] = Array.from({ length: 120 }, (_, index) => ({
        kind: "loudness",
        atSec: index / 4 + 0.1,
        z: index / 4 >= 10 && index / 4 < 10.5 ? 4 : 0,
    }));
    const steady = (fromSec: number, toSec: number): Fact => ({
        kind: "matte",
        fromSec,
        toSec,
        box: whole,
        score: 0.6,
        tops: Array.from({ length: Math.ceil((toSec - fromSec) * 5) }, (_, index) => ({
            atSec: fromSec + index / 5,
            y: 0.25,
        })),
    });
    const context = contextWith({ layout: [{ kind: "head", fromSec: 0, toSec: 30 }] });

    test("the loudest word stands large behind the head while the mask holds still", () => {
        const [word] = wordBehind.propose(factsWith([...said, ...loud, steady(9, 13)]), context);
        const [op] = word.ops;
        expect(op).toMatchObject({ op: "text", text: "KLAKSON", behind: "person", style: "plain" });
        expect(word.toSec - word.atSec).toBeGreaterThanOrEqual(0.8);
        expect(word.toSec - word.atSec).toBeLessThanOrEqual(1.5);
        expect(editWith(word)).toMatchObject({ matte: "a.mp4.matte.json", texts: [{ behind: "person" }] });
    });

    test("without a matte, or with one that flickers in the word, nothing stands behind anybody", () => {
        for (const matte of [[], [steady(0, 9.5)], [steady(10.9, 30)]]) {
            const facts = factsWith([
                ...said,
                ...loud,
                ...matte,
                { kind: "sound", fromSec: 10, toSec: 11, label: "shout", score: 1 },
            ]);
            expect(wordBehind.propose(facts, context)).toEqual([]);
            expect(cutOut.propose(facts, context)).toEqual([]);
        }
    });

    test("the head hides the lower part of the letters only, and without room above it there is no word", () => {
        const canvas = { width: 1080, height: 1920 };
        expect(placeBehind("KLAKSON", [0.02, 0.03], canvas)).toBeNull();
        const place = placeBehind("KLAKSON", [0.25, 0.24, 0.26], canvas);
        expect(place?.y).toBeGreaterThan(0.12);
        expect(place?.y).toBeLessThan(0.25);
        // He rises out of the word for a moment, so it goes no lower than that moment allows.
        expect(placeBehind("KLAKSON", [0.25, 0.25, 0.2], canvas)).toBeNull();
    });

    test("a reaction stops on one frame, and the layer behind the person covers just that frame", () => {
        const facts = factsWith([
            ...said,
            ...loud,
            steady(9, 13),
            { kind: "sound", fromSec: 10.8, toSec: 11.6, label: "shout", score: 1 },
        ]);
        const [cut] = cutOut.propose(facts, context);
        const edit = editWith(cut);
        const slow = edit.clips.filter((clip) => clip.speed < 1);
        const layer = edit.layers?.media[0];
        expect(slow).toHaveLength(1);
        expect(layer).toMatchObject({ source: "movie", behind: "person" });
        expect(layer?.startUs).toBeLessThanOrEqual(slow[0].fromUs);
        expect(layer?.endUs).toBeGreaterThanOrEqual(slow[0].toUs);
    });

    test("the person is looked for in the webcam window, and in the whole picture only when a face fills it", () => {
        const window = { x: 0.74, y: 0, width: 0.26, height: 0.31 };
        const small = heads(12, 30, () => ({ x: 0.2, y: 0.5, width: 0.03, height: 0.05 }));
        const large = heads(0, 6, () => ({ x: 0.4, y: 0.2, width: 0.2, height: 0.35 }));
        const facts = factsWith([
            ...large,
            ...small,
            { kind: "webcam-box", fromSec: 6, toSec: 12, box: window, score: 0.8 },
        ]);
        expect(matteSpans(facts)).toEqual([
            { fromSec: 0, toSec: 6, box: whole },
            { fromSec: 6, toSec: 12, box: window },
        ]);
        expect(steadyMatte(facts, 1, 2)).toBeUndefined();
    });
});
test("a wide mouth is measured against the person: speech is not one, a held shout is", () => {
    const talking = Array.from({ length: 100 }, (_, index) => 0.2 + ((index * 7) % 10) * 0.025);
    const factsOfMouth = (change: (sec: number, usual: number) => number) =>
        factsWith(
            talking.map((usual, index) => ({
                kind: "head",
                atSec: index / 5,
                box: { x: 0.4, y: 0.3, width: 0.2, height: 0.3 },
                mouthOpen: change(index / 5, usual),
            }))
        );
    expect(
        opensWide(
            factsOfMouth((_, usual) => usual),
            10
        )
    ).toBe(false);
    expect(
        opensWide(
            factsOfMouth((sec, usual) => (sec === 10 ? 0.76 : usual)),
            10
        )
    ).toBe(false);
    expect(
        opensWide(
            factsOfMouth((sec, usual) => (sec >= 10 && sec < 10.6 ? 0.9 : usual)),
            10
        )
    ).toBe(true);
});

describe("silence meter", () => {
    const story = [
        ...heads(0, 30, () => ({ x: 0.45, y: 0.25, width: 0.12, height: 0.22 })),
        ...speech(20, "a pak mi řekl že nic."),
    ];

    test("counts the seconds after the last sentence, and a shout ends the joke", () => {
        const [meter] = silenceMeter.propose(factsWith(story), contextWith());
        const counts = meter.ops.map((op) => (op.op === "text" ? [op.from, op.text] : []));
        expect(counts.slice(0, 2)).toEqual([
            [22.8, "TICHO 1 s"],
            [23.8, "TICHO 2 s"],
        ]);
        // The eighth second is cut off by the end of the clip.
        expect(counts).toHaveLength(7);
        const shout: Fact = { kind: "loudness", atSec: 25, z: 5 };
        expect(silenceMeter.propose(factsWith([...story, shout]), contextWith())).toEqual([]);
    });
});

describe("two sides of one moment", () => {
    /** A made-up voice: the same every time, and never the same twice in it. */
    const voice = (count: number, seed: number) => {
        let state = seed;
        return Array.from({ length: count }, () => {
            state = (state * 1103515245 + 12345) % 2147483648;
            return -45 + (state / 2147483648) * 30;
        });
    };

    test("finds the place by sound alone and near the clocks, and is not sure about strangers", () => {
        const all = voice(1200, 7);
        const levels = all.slice(200, 800);
        const other = all.slice(300, 900).map((db, index) => db - 8 + ((index * 7) % 5));
        const found = alignLevels({ levels, other });
        expect(found).toMatchObject({ offsetSec: -5, sure: true });
        expect(alignLevels({ levels, other, guessSec: -7, reachSec: 5 })?.offsetSec).toBe(-5);
        expect(alignLevels({ levels, other, guessSec: 12, reachSec: 5 })?.sure).toBe(false);
        expect(alignLevels({ levels, other: voice(600, 99) })?.sure).toBe(false);
    });

    test("the picture goes to the one whose own stream gets louder", () => {
        const speaks = (from: number, to: number) =>
            Array.from({ length: 400 }, (_, index) => (index / 20 >= from && index / 20 < to ? -15 : -40));
        const turns = turnsOfOther({ levels: speaks(2, 8), other: speaks(11, 15), offsetSec: 1 });
        expect(turns).toHaveLength(1);
        expect(turns[0].fromSec).toBeCloseTo(10, 0);
        expect(turns[0].toSec).toBeCloseTo(14, 0);
    });

    test("the clocks of both recordings give the first guess", () => {
        const clip = (startedAt: string | null, fromSec: number) =>
            clipSchema.parse({
                version: 1 as const,
                id: "a",
                title: "",
                streamer: null,
                language: null,
                movie: "/tmp/a.mp4",
                durationSec: 30,
                source: { site: "twitch" as const, url: null, fromSec, toSec: fromSec + 30, startedAt, chat: null },
                candidateId: null,
                createdAt: "2026-01-01T00:00:00.000Z",
            });
        expect(clockOffset(clip("2026-01-01T10:00:00Z", 600), clip("2026-01-01T10:05:00Z", 290))).toBe(10);
        expect(clockOffset(clip(null, 600), clip("2026-01-01T10:05:00Z", 290))).toBeNull();
    });

    test("cuts are layers of the other movie at its own time, in the place of the face when the picture is stacked", () => {
        const pair: Pair = {
            version: 1,
            movie: "/tmp/a.mp4",
            other: { movie: "/tmp/b.mp4", streamer: "streamer-b", durationSec: 25, ...SOURCE },
            offsetSec: -2,
            by: "clock and sound",
            score: 0.8,
            turns: [
                { fromSec: 1, toSec: 5, face: null },
                { fromSec: 20, toSec: 29, face: { x: 0.8, y: 0.1, width: 0.05, height: 0.1 } },
            ],
        };
        const webcam: Box = { x: 0.7, y: 0, width: 0.3, height: 0.3 };
        const layout = [
            { kind: "head" as const, fromSec: 0, toSec: 14 },
            { kind: "stack" as const, fromSec: 14, toSec: 30, webcam, game: webcam, seam: 0.4 },
        ];
        const [sides] = twoSides.propose(factsWith([]), contextWith({ pair, layout }));
        const media = editWith(sides).layers?.media ?? [];
        expect(media.map((layer) => [layer.startUs / 1e6, layer.endUs / 1e6, layer.videoStartMs, layer.y])).toEqual([
            [2, 5, 0, 0.5],
            [20, 27, 18_000, 0.2],
        ]);
        const crop = media[1].crop;
        expect(((crop?.width ?? 0) * 1920) / ((crop?.height ?? 1) * 1080)).toBeCloseTo(1080 / (1920 * 0.4), 1);
        expect(twoSides.propose(factsWith([]), contextWith({ layout }))).toEqual([]);
    });
});

test("chat texts have one place function: the punchline moves off a source caption too", () => {
    const facts = factsWith([
        ...speech(8, "dneska konečně vyhrajeme celou tuhle partii"),
        ...["Dneska konečně", "vyhrajeme celou", "tuhle partii"].map(
            (text, index): Fact => ({
                kind: "screen-text",
                atSec: 8 + index,
                text,
                box: { x: 0.2, y: 0.66, width: 0.6, height: 0.08 },
            })
        ),
        { kind: "chat-spike", fromSec: 9, toSec: 12, people: 20, z: 6, sample: ["to snad nemyslíš vážně?"] },
    ]);
    const [chat] = chatPunchline.propose(facts, contextWith());
    expect(takenBy(chat.ops).some((text) => overlap(text.box, { x: 0.2, y: 0.66, width: 0.6, height: 0.08 }))).toBe(
        false
    );
});

describe("what stands in a cut", () => {
    class AtFive extends ClipEffect<never[]> {
        readonly id = "at-five";
        readonly title = "At five";
        readonly about = "A made-up effect.";
        readonly group = "words";
        readonly worth = 1;
        readonly params = [];
        readonly when = defineFact<null>({
            id: "at-five",
            phrase: "five",
            none: "no five",
            find: () => [{ fromSec: 5, toSec: 5.5, peakSec: 5, score: 1, sure: 1, say: "five", data: null }],
        });

        build(): Built {
            return { ops: [], does: "Stands" };
        }
    }

    test("an effect before a part that is kept later is not proposed", () => {
        const proposals = (fromSec: number) =>
            new AtFive().propose(factsWith([]), contextWith({ kept: [{ fromSec, toSec: 20 }] }));

        expect(proposals(0)).toHaveLength(1);
        expect(proposals(10)).toEqual([]);
    });

    test("a reaction in a cut is not the best moment", () => {
        const facts = factsWith([
            { kind: "signal", id: "scream", fromSec: 12, toSec: 13, peakSec: 12, score: 1, sure: 1, say: "a scream" },
        ]);
        const best = (from: number) =>
            shapeOf({
                facts,
                context: contextWith({
                    kept: [
                        { fromSec: 0, toSec: 5 },
                        { fromSec: from, toSec: 20 },
                    ],
                }),
            }).best;

        expect(best(10)?.peakSec).toBe(12);
        expect(best(15)).toBeNull();
    });
});

describe("a picture that stops or comes closer at the right time", () => {
    test("no freeze inside a word that is being said", () => {
        const rule = mayStop[3];
        const moment = { fromSec: 10.2, toSec: 10.2, peakSec: 10.2, score: 1, sure: 1, say: "", parts: [] };
        const facts = factsWith([{ kind: "word", fromSec: 10, toSec: 11, text: "počkej", estimated: false }]);
        const scene = { facts, context: contextWith() };

        expect(rule.check(moment, scene).ok).toBe(false);
        expect(rule.check({ ...moment, peakSec: 10.85 }, scene).ok).toBe(true);
    });

    test("a zoom that a person moved takes the face of that time and ends with its scene", () => {
        const first = { x: 0.1, y: 0.2, width: 0.08, height: 0.14 };
        const later = { x: 0.7, y: 0.2, width: 0.08, height: 0.14 };
        const facts = factsWith([...heads(0, 10, () => first), ...heads(10, 30, () => later)]);
        const layout = [
            { kind: "source" as const, fromSec: 0, toSec: 10 },
            { kind: "source" as const, fromSec: 10, toSec: 13 },
        ];
        const zoom = zoomOn(
            { fromSec: 4, toSec: 7, atSec: 5, scale: 1.2, easeOutSec: 0.4, leastSec: 0.6 },
            { strength: 1.2, speed: 0.4, target: null, when: { fromSec: 12, toSec: 15 } },
            { facts, context: contextWith({ layout }) }
        );

        expect("refused" in zoom ? null : zoom.to).toBe(13);
        expect("refused" in zoom ? 0 : zoom.target.x).toBeGreaterThan(0.5);
    });
});

describe("two who speak over two parts of the head layout", () => {
    test("are shown above each other in both parts", () => {
        const facts: Fact[] = Array.from({ length: 60 }, (_, index) => {
            const atSec = index * 0.2;
            const isBoth = atSec >= 3 && atSec < 9;
            const head = (x: number, speaks: boolean): Fact => ({
                kind: "head",
                atSec,
                box: { x, y: 0.2, width: 0.1, height: 0.18 },
                mouthOpen: speaks && index % 2 === 0 ? 0.9 : 0.3,
            });
            return [head(0.15, true), head(0.72, isBoth)];
        }).flat();
        const layout = [
            { kind: "head" as const, fromSec: 0, toSec: 5 },
            { kind: "head" as const, fromSec: 6, toSec: 12 },
        ];
        const made = headCenter.build(
            { fromSec: 0, toSec: 12, peakSec: 0, score: 1, sure: 1, say: "", parts: [] },
            { closer: 1, aside: 0, room: null, follow: "always", both: true },
            { facts: factsWith(facts, 12), context: contextWith({ layout }) }
        );
        const starts =
            "refused" in made ? [] : made.ops.flatMap((op) => (op.op === "layerAdd" ? [op.startUs ?? 0] : []));

        expect(starts.some((us) => us === 6_000_000)).toBe(true);
    });
});

describe("a replay of a moment that is talked over", () => {
    test("counts the words to the end of the range that plays again", () => {
        const motion: Fact[] = Array.from({ length: 30 }, (_, index) => ({
            kind: "motion",
            atSec: index * 0.5,
            columns: 2,
            cells: index * 0.5 === 11 ? "ffffffff" : "10101010",
        }));
        const facts = factsWith([
            ...motion,
            ...speech(10.3, "a b c d"),
            { kind: "sound", label: "laugh", fromSec: 9.8, toSec: 10.4, score: 0.9 },
            { kind: "loudness", atSec: 10, z: 4 },
            ...heads(0, 20, () => ({ x: 0.83, y: 0.1, width: 0.07, height: 0.13 })),
        ]);
        const { why, moments } = instantReplay.consider({ facts, context: contextWith() });

        expect([why, ...moments.map((item) => item.why)].join(" ")).toContain("words are said");
    });
});

describe("what a pass over the clips keeps", () => {
    test("a full cache takes no more, and a clip that is gone gives its room back", () => {
        const kept = keptFor<number>(2);
        for (const [index, id] of ["a", "b", "c"].entries()) {
            kept.set(id, index);
        }

        expect(["a", "b", "c"].map((id) => kept.get(id))).toEqual([0, 1, undefined]);
        kept.only(new Set(["b", "c"]));
        kept.set("c", 2);
        expect(["a", "b", "c"].map((id) => kept.get(id))).toEqual([undefined, 1, 2]);
    });
});

test("finds the words around a second as a look at every word would", () => {
    const words = Array.from({ length: 300 }, (_, index) => {
        const fromSec = (index * 53) % 200;
        return {
            fromSec,
            toSec: fromSec + (index % 3),
            text: index % 4 === 0 ? "ano" : `slovo${"x".repeat(index % 5)}`,
        };
    });
    const around = saidAround(words);

    for (const atSec of [0, 7.5, 60, 199, 260]) {
        const slow = words
            .filter((word) => word.toSec <= atSec + 1 && word.fromSec >= atSec - 12)
            .map((word) => word.text)
            .filter((word) => word.length >= 5);
        expect(around(atSec).sort()).toEqual(slow.sort());
    }
});
