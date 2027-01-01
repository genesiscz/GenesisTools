import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { changesOf } from "../commands/typed-values";
import type { ArchiveEntry } from "./archive";
import { type ChatLineFact, chatLineFacts } from "./chat-lines";
import type { Clip } from "./clip";
import { EFFECTS, propose } from "./director";
import { apartText, BeforeAfter, beforeAfter, saveBefore } from "./effects/before-after";
import { calledIt } from "./effects/called-it";
import { chatPunchline } from "./effects/chat-punchline";
import { chatStorm, mostAtOnce } from "./effects/chat-storm";
import { DictionaryCard } from "./effects/dictionary-card";
import { emoteRain } from "./effects/emote-rain";
import { ExcuseCounter, saidUpTo } from "./effects/excuse-counter";
import { FactCheck } from "./effects/fact-check";
import { InnerVoice } from "./effects/inner-voice";
import { moodLine } from "./effects/mood-line";
import { RunningGag } from "./effects/running-gag";
import { SeriesCard } from "./effects/series-card";
import { speechBubble } from "./effects/speech-bubble";
import { unfinishedEnd } from "./effects/unfinished-end";
import { barText, findVote, voteBar, voteOf } from "./effects/vote-bar";
import { emotePeak } from "./emote-art";
import { type Fact, saveFacts } from "./facts";
import type { LayoutSpan } from "./layout";
import { valueReader } from "./params";
import { takenBy } from "./place-text";
import type { Proposal } from "./proposals";
import { contextWith, factsWith, HEAD, heads, speech, WEBCAM } from "./test-facts";

const line = (atSec: number, by: number, text: string, emotes: string[] = []): ChatLineFact => ({
    kind: "chat-line",
    atSec,
    text,
    by,
    emotes: emotes.map((name) => ({ id: name, name })),
});

const texts = (proposals: Proposal[]) =>
    proposals.flatMap((proposal) => proposal.ops.flatMap((op) => (op.op === "text" ? [op.text] : [])));

const head = heads(0, 30, () => HEAD);

describe("the chat in the picture", () => {
    const stack: LayoutSpan = {
        kind: "stack",
        fromSec: 0,
        toSec: 30,
        seam: 0.4,
        webcam: WEBCAM,
        game: { x: 0.1, y: 0, width: 0.5, height: 1 },
    };
    const wild = contextWith({ layout: [stack], look: { ...contextWith().look, mode: "wild" } });
    const spikeOf = (...messages: Array<[number, string]>): Fact => ({
        kind: "chat-spike",
        fromSec: 8,
        toSec: 16,
        people: 30,
        z: 8,
        sample: [],
        messages: messages.map(([atSec, text]) => ({ atSec, text })),
    });

    test("the same word from nine people is one message with a number that grows", () => {
        const same = Array.from({ length: 9 }, (_, index): [number, string] => [
            10 + index * 0.4,
            index % 2 ? "gg" : "GG!",
        ]);
        const [storm] = chatStorm.propose(factsWith([...head, spikeOf(...same, [11, "to snad ne"])]), wild);
        const shown = texts([storm]);
        expect(shown.filter((text) => /gg/i.test(text)).at(0)).toBe("gg");
        expect(shown.filter((text) => /gg/i.test(text)).at(-1)).toBe("gg\u00A0×9");
        expect(shown).toContain("to snad ne");
        const places = new Set(
            storm.ops.flatMap((op) => (op.op === "text" && /gg/i.test(op.text) ? [`${op.x} ${op.y}`] : []))
        );
        expect(places.size).toBe(1);
    });

    test("a face that was not found for a while is still there, so nothing stands on the camera", () => {
        const many = Array.from({ length: 12 }, (_, index): [number, string] => [
            10 + index * 0.4,
            `zpráva číslo ${index}`,
        ]);
        const [storm] = chatStorm.propose(factsWith([...heads(0, 9, () => HEAD), spikeOf(...many)]), wild);
        expect(takenBy(storm.ops).length).toBeGreaterThan(5);
        expect(takenBy(storm.ops).filter(({ box }) => box.y < stack.seam)).toEqual([]);
    });

    test("a line needs somebody who laughs at it or a moment that it answers, and only the wild mode does without", () => {
        const written = spikeOf([12, "to snad nemyslíš vážně"]);
        const smile: Fact = { kind: "sound", label: "laugh", fromSec: 14, toSec: 15, score: 0.5 };
        const comes = (facts: Fact[], context = contextWith({ layout: [stack] })) =>
            chatPunchline.propose(factsWith([...head, ...facts]), context).map((item) => item.reason);
        expect(comes([written])).toEqual([]);
        expect(comes([written], wild)).toHaveLength(1);
        expect(comes([written, smile])[0]).toContain("he reacts right after it was written");
    });

    test("one word is no punchline, also when it is written twice", () => {
        const none = factsWith([...head, spikeOf([12, "COOKED"], [13, "gg"], [14, "cooked COOKED"])]);
        expect(chatPunchline.propose(none, contextWith({ layout: [stack] }))).toEqual([]);
    });
});

const entry = (id: string, sentences: Array<[number, string]>): ArchiveEntry => ({
    version: 1,
    id,
    streamer: "streamer-a",
    url: `https://www.youtube.com/watch?v=${id}`,
    title: null,
    date: null,
    dateOf: null,
    language: "cs",
    segments: sentences.map(([start, text]) => ({ start, end: start + 2, text })),
});

describe("chat facts", () => {
    test("people are numbers, the minute before is kept and bots are not", () => {
        const path = join(tmpdir(), `clips-chat-${process.pid}.jsonl`);
        const row = (offsetSec: number, name: string, text: string) =>
            SafeJSON.stringify({ offsetSec, user: { name }, text, emotes: [{ id: "25", name: "Kappa" }] });
        writeFileSync(path, [row(95, "alice", "spadne"), row(101, "Nightbot", "ad"), row(103, "bob", "1")].join("\n"));

        const facts = chatLineFacts({ path, fromSec: 100, toSec: 130 });

        expect(facts.map((fact) => [fact.atSec, fact.earlierSec, fact.by])).toEqual([
            [0, 5, 0],
            [3, undefined, 1],
        ]);
    });
});

describe("chat facts at the edges of a clip", () => {
    test("rounding moves no message past the start or the end", () => {
        const path = join(tmpdir(), `clips-chat-edges-${process.pid}.jsonl`);
        const row = (offsetSec: number, name: string) => SafeJSON.stringify({ offsetSec, user: { name }, text: "a" });
        writeFileSync(path, [row(9.9999, "alice"), row(10.9999, "bob")].join("\n"));

        const facts = chatLineFacts({ path, fromSec: 10, toSec: 11 });

        expect(facts.map((fact) => [fact.atSec, fact.earlierSec])).toEqual([
            [0, 0.001],
            [0.999, undefined],
        ]);
    });
});

describe("vote bar", () => {
    const votes = Array.from({ length: 12 }, (_, i) => line(5 + i * 0.5, i, i % 3 === 0 ? "2222" : "1"));

    test("a vote is a message that says one side and nothing else", () => {
        expect(voteOf("WWWW", ["w", "l"])).toBe(0);
        expect(voteOf("ano ano", ["ano", "ne"])).toBe(0);
        expect(voteOf("1 den", ["1", "2"])).toBeNull();
    });

    test("counts each person once and draws the real split", () => {
        const found = findVote([...votes, line(12, 0, "1")]);

        expect(found?.voters).toBe(12);
        expect(barText(["1", "2"], [8, 4])).toContain("8 : 4");
        expect(texts(voteBar.propose(factsWith(votes), contextWith())).at(-1)).toContain("8 : 4");
    });

    test("a chat that agrees has no vote", () => {
        expect(findVote(votes.map((vote) => ({ ...vote, text: "1" })))).toBeNull();
    });
});

describe("chat mood line", () => {
    test("one text for each second, only when the chat is alive", () => {
        const many = Array.from({ length: 40 }, (_, i) => line(10 + (i % 5) * 0.2, i, "xd"));

        const wild = contextWith({ look: { ...contextWith().look, mode: "wild" } });

        expect(texts(moodLine.propose(factsWith(many), wild))).toHaveLength(30);
        expect(moodLine.propose(factsWith(many.slice(0, 5)), wild)).toEqual([]);
        // It moves for the whole clip, so it does not come by itself in the normal mode.
        expect(moodLine.propose(factsWith(many), contextWith())).toEqual([]);
    });
});

describe("the one who was right", () => {
    test("shows a foretelling message at the start and again at the moment, and is off at first", () => {
        const facts = factsWith([
            line(3, 1, "to bude lítat peří"),
            { kind: "chat-spike", fromSec: 20, toSec: 25, people: 20, z: 6, sample: [] },
        ]);

        const [proposal] = calledIt.propose(facts, contextWith());

        expect(texts([proposal])).toEqual(["💬 „to bude lítat peří“", "💬 „to bude lítat peří“\nnapsáno o 17 s dřív"]);
        expect(calledIt.offAtFirst).toBe(true);
    });
});

describe("emote rain", () => {
    const wall = Array.from({ length: 6 }, (_, i) => line(8 + i * 0.3, i, "KEKW", ["KEKW"]));

    test("the peak needs different people, not one who repeats", () => {
        expect(emotePeak(wall)?.people).toBe(6);
        expect(emotePeak(wall.map((item) => ({ ...item, by: 1 })))).toBeNull();
    });

    test("falls in steps and comes to rest around the head", () => {
        const art: Fact = { kind: "emote-art", atSec: 8, name: "KEKW", file: "/cache/1.png", people: 9, uses: 6 };
        const [proposal] = emoteRain.propose(factsWith([art, ...head]), contextWith());

        expect(proposal.ops).toHaveLength(36);
        expect(proposal.ops.every((op) => op.op === "layerAdd" && op.file === "/cache/1.png")).toBe(true);
    });

    test("without a head there is nothing to land on", () => {
        const art: Fact = { kind: "emote-art", atSec: 8, name: "KEKW", file: "/cache/1.png", people: 9, uses: 6 };

        expect(emoteRain.propose(factsWith([art]), contextWith())).toEqual([]);
    });
});

describe("speech bubble", () => {
    test("follows the head, and does not stand with the other captions", () => {
        const facts = factsWith([...speech(2, "dnes to bude fakt velký průšvih kamaráde"), ...head]);
        const [bubble] = speechBubble.propose(facts, contextWith());

        expect(texts([bubble]).every((text) => text.includes("▲") || text.includes("▼"))).toBe(true);
        const kept = propose({ facts, context: contextWith() }).map((proposal) => proposal.effect);
        expect(kept.filter((id) => id === "speech-bubble" || id === "acting-captions")).toHaveLength(1);
    });
});

describe("counters", () => {
    const facts = factsWith([...speech(4, "kámo to je lag"), ...speech(10, "kámo"), ...head]);

    test("counts what the recording said before the clip, and names the hours", () => {
        const before = entry("abc", [
            [100, "Kámo, kámo, kámo, kámo, kámo, kámo, kámo, kámo."],
            [9000, "kámo"],
        ]);

        const found = new ExcuseCounter(() => ({ entry: before, fromSec: 7200 })).propose(facts, contextWith());

        expect(texts(found)).toEqual(["kámo: 9×\nza 2 h streamu", "kámo: 10×\nza 2 h streamu"]);
    });

    test("a named gag counts the recordings that hold it", () => {
        const context = contextWith({
            streamer: { version: 1, slug: "streamer-a", words: { gag: ["to je lag"] }, effects: {} } as never,
        });
        const others = [entry("a", [[1, "No to je lag, jo."]]), entry("b", [[1, "nic"]])];

        expect(texts(new RunningGag(() => others).propose(facts, context))).toEqual(["„to je lag“\nv 2 z 3 záznamů"]);
    });
});

describe("cards, stamps and thoughts", () => {
    const facts = factsWith([...speech(4, "měla čerstvou tracheotomii"), ...head]);

    test("a card needs the word to be said", () => {
        const cards = [
            { word: "tracheotomii", gloss: "otvor do průdušnice" },
            { word: "defibrilátor", gloss: "x" },
        ];

        expect(texts(new DictionaryCard(() => cards).propose(facts, contextWith()))).toEqual([
            "tracheotomii\notvor do průdušnice",
        ]);
    });

    test("a stamp carries its source", () => {
        const check = { atSec: 5, claim: "x", verdict: "false" as const, source: "https://www.example.org/a" };

        expect(texts(new FactCheck(() => [check]).propose(facts, contextWith()))).toEqual([
            "❌ NENÍ PRAVDA\nzdroj: example.org",
        ]);
    });

    test("an inner voice is always marked", () => {
        const found = new InnerVoice(() => [{ atSec: 6, text: "Měl jsem mlčet." }]).propose(facts, contextWith());

        expect(texts(found)).toEqual(["💭 vnitřní hlas:\nMěl jsem mlčet."]);
    });
});

describe("start and end", () => {
    test("the unfinished end cuts before the sentence that leads to the reaction", () => {
        const facts = factsWith([
            ...speech(8, "a víš co se stalo?"),
            ...speech(12, "on tam fakt spadl"),
            { kind: "chat-spike", fromSec: 15, toSec: 18, people: 30, z: 8, sample: [] },
        ]);

        const [proposal] = unfinishedEnd.propose(facts, contextWith());

        expect(proposal.ops.at(-1)).toEqual({ op: "cut", from: 12, to: 30 });
    });

    test("the series card numbers the clips of one streamer in the order they were made", () => {
        const clip = (id: string, createdAt: string, streamer = "streamer-a") => ({ id, streamer, createdAt }) as Clip;
        const all = [clip("a", "2026-01-01"), clip("x", "2026-01-02", "streamer-b"), clip("b", "2026-01-03")];

        const [card] = new SeriesCard(() => all).propose(factsWith([]), contextWith({ clip: all[2] }));

        expect(card.ops[0]).toMatchObject({ op: "introCard", title: "Streamer-a", subtitle: "DÍL 2" });
    });

    test("before and after names the time between two tries of one recording", () => {
        const before = {
            version: 1 as const,
            earlierMovie: "/movies/first.mp4",
            earlierFromSec: 2,
            fromSec: 0,
            seconds: 6,
            apartSec: 8040,
            source: { width: 1920, height: 1080 },
        };
        const [proposal] = new BeforeAfter(() => ({ before, face: { box: HEAD, isWindow: false } })).propose(
            factsWith([]),
            contextWith()
        );

        expect(texts([proposal])).toEqual(["PŘED\no 2 h 14 min dřív", "PO"]);
        expect(EFFECTS.some((effect) => effect.id === "before-after")).toBe(true);
    });

    test("the words of before and after keep off a hook that stands at the line between the halves", () => {
        const before = {
            version: 1 as const,
            earlierMovie: "/movies/first.mp4",
            earlierFromSec: 2,
            fromSec: 0,
            seconds: 6,
            apartSec: null,
            source: { width: 1920, height: 1080 },
        };
        const hook = { effect: "hook", box: { x: 0.15, y: 0.38, width: 0.7, height: 0.09 }, fromSec: 0, toSec: 5 };
        const effect = new BeforeAfter(() => ({ before, face: { box: HEAD, isWindow: false } }));
        const placesOf = (standing: Array<typeof hook>) =>
            effect
                .propose(factsWith([]), contextWith({ standing }))[0]
                .ops.flatMap((op) => (op.op === "text" && op.y !== undefined ? [op.y] : []));

        const [first, second] = placesOf([]);
        const [moved, same] = placesOf([hook]);

        expect(first).toBeCloseTo(0.435, 2);
        expect(moved).toBeLessThan(hook.box.y);
        expect(same).toBe(second);
    });
});

describe("places and times that have to be the right ones", () => {
    const tuned = (effect: string, values: Record<string, string | number | boolean>) =>
        contextWith({ values: valueReader((id) => (id === effect ? [values] : [])) });

    test("words that a person typed get no time at which they were written", () => {
        const facts = factsWith([
            line(3, 1, "to bude lítat peří"),
            { kind: "chat-spike", fromSec: 20, toSec: 25, people: 20, z: 6, sample: [] },
        ]);
        const [proposal] = calledIt.propose(facts, tuned("called-it", { text: "tohle jsem nečekal" }));

        expect(texts([proposal]).join(" ")).not.toContain("napsáno");
        expect(proposal.reason).not.toContain("before the moment");
    });

    test("a row of one word that ends at once still shows how many wrote it", () => {
        const same = Array.from({ length: 6 }, (_, index): [number, string] => [10 + index * 0.1, "gg"]);
        const wild = contextWith({ look: { ...contextWith().look, mode: "wild" } });
        const spike: Fact = {
            kind: "chat-spike",
            fromSec: 8,
            toSec: 16,
            people: 30,
            z: 8,
            sample: [],
            messages: [...same, [11, "to snad ne"] as const, [11.2, "ahoj"] as const].map(([atSec, text]) => ({
                atSec,
                text,
            })),
        };
        const [storm] = chatStorm.propose(factsWith([...heads(0, 30, () => HEAD), spike]), wild);

        expect(texts([storm])).toContain("gg\u00A0×6");
    });

    test("a card waits for a time at which the rare word is said with nobody laughing", () => {
        const facts = factsWith([
            ...speech(4, "tracheotomii"),
            ...speech(20, "tracheotomii"),
            { kind: "sound", label: "laugh", fromSec: 3, toSec: 7, score: 0.9 },
            ...heads(0, 30, () => HEAD),
        ]);
        const cards = [{ word: "tracheotomii", gloss: "otvor" }];
        const found = new DictionaryCard(() => cards).propose(facts, contextWith());

        expect(found.map((item) => item.atSec)).toEqual([20]);
    });

    test("emotes that fall to the floor do not land on each other", () => {
        const art: Fact = { kind: "emote-art", atSec: 8, name: "KEKW", file: "/cache/1.png", people: 9, uses: 7 };
        const [proposal] = emoteRain.propose(
            factsWith([art, ...heads(0, 30, () => HEAD)]),
            tuned("emote-rain", { land: "floor", drops: 7 })
        );
        const columns = new Set(proposal.ops.map((op) => (op.op === "layerAdd" ? op.x : 0)));

        expect(columns.size).toBe(7);
    });

    test("a word that a caption says after the start of the clip is not counted before it", () => {
        const recording = entry("abc", []);
        recording.segments = [{ start: 9, end: 13, text: "no to ten lag" }];

        expect(saidUpTo(recording, "lag", 10)).toBe(0);
        expect(saidUpTo(recording, "lag", 13)).toBe(1);
    });

    test("a thought waits until the word that is on is over", () => {
        const facts = factsWith([
            { kind: "word", fromSec: 4, toSec: 5.8, text: "nooo", estimated: false },
            ...speech(9.5, "tak"),
        ]);
        const [thought] = new InnerVoice(() => [{ atSec: 5, text: "Mlč." }]).propose(facts, contextWith());

        expect(thought.atSec).toBeGreaterThanOrEqual(5.8);
    });

    test("the minutes between two tries never read sixty", () => {
        expect(apartText(7199)).toBe("2 h 0 min");
        expect(apartText(3599)).toBe("1 h 0 min");
        expect(apartText(20)).toBe("1 min");
    });

    test("the earlier half shows the person of that part and ends where the earlier recording ends", () => {
        const folder = mkdtempSync(join(tmpdir(), "clips-before-"));
        const earlier = join(folder, "earlier.mp4");
        const movie = join(folder, "now.mp4");
        writeFileSync(earlier, "");
        const early = { x: 0.1, y: 0.1, width: 0.05, height: 0.1 };
        const late = { x: 0.6, y: 0.4, width: 0.2, height: 0.3 };
        const kept = [...heads(0, 6, () => early), ...heads(30, 36, () => late)];
        saveFacts({ ...factsWith(kept, 40), movie: earlier });
        saveBefore(movie, {
            version: 1,
            earlierMovie: earlier,
            earlierFromSec: 0,
            fromSec: 0,
            seconds: 6,
            apartSec: null,
            source: { width: 1920, height: 1080 },
        });
        const facts = { ...factsWith([], 90), movie };
        const values = valueReader((id) => (id === "before-after" ? [{ when: { fromSec: 0, toSec: 60 } }] : []));
        const [proposal] = beforeAfter.propose(facts, contextWith({ values, kept: [{ fromSec: 0, toSec: 90 }] }));
        const layer = proposal.ops.find((op) => op.op === "layerAdd" && op.name === "Before");

        expect(layer).toMatchObject({ endUs: 40_000_000 });
        // The crop is around the small head near the start, not the larger one at 30 s.
        expect(layer?.op === "layerAdd" ? (layer.crop?.x ?? 1) + (layer.crop?.width ?? 0) / 2 : 1).toBeLessThan(0.5);
    });
});

describe("a switch that is typed", () => {
    const params = [{ id: "hours", label: "Hours", kind: "switch" as const, default: true }];

    test("takes on and off and refuses a typo", () => {
        expect(changesOf(["hours=off"], params)).toEqual({ hours: false });
        expect(changesOf(["hours=on"], params)).toEqual({ hours: true });
        expect(() => changesOf(["hours=ture"], params)).toThrow("cannot take");
    });
});

describe("counting over a long chat", () => {
    test("the vote of the sliding window is the one that a look at every vote finds", () => {
        const many = Array.from({ length: 400 }, (_, i) =>
            line(Math.floor((i * 37) % 997) / 3, (i * 7) % 61, (i * 11) % 5 < 2 ? "2" : "1")
        );
        const sorted = [...many].sort((a, b) => a.atSec - b.atSec);
        let best: { voters: number; from: number; votes: number } | null = null;

        for (const [index, first] of sorted.entries()) {
            const window = sorted.slice(index).filter((vote) => vote.atSec < first.atSec + 30);
            const latest = new Map(window.map((vote) => [vote.by, vote.text]));
            const two = [...latest.values()].filter((text) => text === "2").length;
            const splits = latest.size >= 8 && Math.min(two, latest.size - two) >= Math.max(2, latest.size * 0.1);

            if (splits && latest.size > (best?.voters ?? 0)) {
                best = { voters: latest.size, from: first.atSec, votes: window.length };
            }
        }

        const found = findVote(many, { voters: 8, smaller: 0.1 });
        expect(found && { voters: found.voters, from: found.votes[0].atSec, votes: found.votes.length }).toEqual(best);
    });

    test("messages that follow each other do not stand in the picture at once", () => {
        const shown = (fromSec: number, toSec: number) => ({
            fromSec,
            toSec,
            box: { x: 0, y: 0, width: 1, height: 1 },
        });
        const during = { fromSec: 0, toSec: 10 };
        expect(mostAtOnce([shown(0, 3), shown(3, 6), shown(6, 9)], during)).toBe(1);
        expect(mostAtOnce([shown(0, 5), shown(4, 8), shown(7, 9)], during)).toBe(2);
    });
});
