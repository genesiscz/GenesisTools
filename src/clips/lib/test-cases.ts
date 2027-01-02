import type { ArchiveEntry } from "./archive";
import type { Clip } from "./clip";
import type { ClipEffect } from "./clip-effect";
import { BeforeAfter } from "./effects/before-after";
import { DictionaryCard } from "./effects/dictionary-card";
import { ExcuseCounter } from "./effects/excuse-counter";
import { FactCheck } from "./effects/fact-check";
import { InnerVoice } from "./effects/inner-voice";
import { RunningGag } from "./effects/running-gag";
import { SeriesCard } from "./effects/series-card";
import type { Box, Fact } from "./facts";
import type { ClipLook } from "./look";
import type { Paired } from "./pair";
import type { ParamValue } from "./params";
import type { ClipContext } from "./proposals";
import { HEAD, heads, speech, WEBCAM } from "./test-facts";

/** One made-up clip for each effect, in which its condition holds. */
export interface EffectCase {
    facts: Fact[];
    context?: Partial<ClipContext>;
    look?: Partial<ClipLook>;
    /** The effect with a reader of its own, for one that reads a file. */
    effect?: ClipEffect;
    /** Values that say something in this clip, for a control whose lowest and highest value cannot be guessed. */
    values?: Readonly<Record<string, readonly ParamValue[]>>;
    /** Controls that change what another effect writes, such as the captions, and nothing of its own. */
    elsewhere?: readonly string[];
    /** Where a person puts it, when the condition does not say it. */
    atSec?: number;
}

const PERSON: Box = { x: 0.42, y: 0.25, width: 0.16, height: 0.3 };
const WHOLE: Box = { x: 0, y: 0, width: 1, height: 1 };
/** What he plays stops at 15 s with a loud sound, and he puts his hand on his face. */
export const crash: Fact[] = [
    { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 },
    ...heads(0, 30, () => HEAD),
    ...Array.from(
        { length: 60 },
        (_, index): Fact => ({
            kind: "motion",
            atSec: index / 2,
            columns: 16,
            cells: (index / 2 < 15 ? "20" : "00").repeat(144),
        })
    ),
    ...[14, 14.25, 14.5, 14.75].map((atSec): Fact => ({ kind: "loudness", atSec, z: 5 })),
    ...Array.from({ length: 50 }, (_, index): Fact => ({ kind: "loudness", atSec: index / 4, z: 0 })),
    { kind: "sound", label: "laugh", fromSec: 16, toSec: 18, score: 0.45 },
];
const low = heads(0, 30, () => ({ x: 0.45, y: 0.5, width: 0.08, height: 0.12 }));
const webcam: Fact = { kind: "webcam-box", fromSec: 0, toSec: 30, box: WEBCAM, score: 1 };
const small = heads(0, 30, () => HEAD);
const alone = heads(0, 30, () => PERSON);
const sound = (label: "laugh" | "shout" | "music", fromSec: number, toSec: number, score = 0.9): Fact => ({
    kind: "sound",
    label,
    fromSec,
    toSec,
    score,
});
const loud = (atSec: number, z = 5): Fact => ({ kind: "loudness", atSec, z });
const line = (atSec: number, text: string, box: Partial<Box> = {}): Fact => ({
    kind: "screen-text",
    atSec,
    text,
    box: { x: 0.1, y: 0.4, width: 0.25, height: 0.02, ...box },
});
const counter = (atSec: number, text: string): Fact => ({
    kind: "screen-text",
    atSec,
    text,
    box: { x: 0.1, y: 0.4, width: 0.08, height: 0.02 },
    toSec: atSec + 4,
    readings: 5,
});
const spike = (messages: Array<{ atSec: number; text: string }> = []): Fact => ({
    kind: "chat-spike",
    fromSec: 9,
    toSec: 14,
    people: 30,
    z: 8,
    sample: ["KEKW", "to snad není možné"],
    ...(messages.length > 0 ? { messages } : {}),
});
const chatLine = (atSec: number, by: number, text: string): Fact => ({
    kind: "chat-line",
    atSec,
    text,
    by,
    emotes: [],
});
const cutOut: Fact = {
    kind: "matte",
    fromSec: 5,
    toSec: 20,
    box: WHOLE,
    score: 0.8,
    tops: Array.from({ length: 75 }, (_, index) => ({ atSec: 5 + index / 5, y: 0.25 })),
};
const moving = (amount: (sec: number, column: number) => number): Fact[] =>
    Array.from({ length: 60 }, (_, index) => ({
        kind: "motion",
        atSec: index / 2 + 0.25,
        columns: 16,
        cells: Array.from({ length: 144 }, (_, cell) =>
            Math.round(amount(index / 2 + 0.25, cell % 16))
                .toString(16)
                .padStart(2, "0")
        ).join(""),
    }));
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
const paired: Paired = {
    other: { movie: "/movies/streamer-b.mp4", streamer: "streamer-b", durationSec: 40, width: 1920, height: 1080 },
    offsetSec: 2,
    by: "sound",
    score: 0.8,
    turns: [
        { fromSec: 4, toSec: 8, face: PERSON },
        { fromSec: 14, toSec: 17, face: PERSON },
    ],
};
/** Two heads far apart; both mouths move from second 4 to 8. */
const twoSpeakers = Array.from({ length: 60 }, (_, index) => index).flatMap((index): Fact[] => {
    const atSec = index * 0.2;
    const head = (x: number, speaks: boolean): Fact => ({
        kind: "head",
        atSec,
        box: { x, y: 0.2, width: 0.1, height: 0.18 },
        mouthOpen: speaks && index % 2 === 0 ? 0.9 : 0.3,
    });
    return [head(0.15, true), head(0.72, atSec >= 4 && atSec < 8)];
});
const pair = { version: 1 as const, movie: "/movies/streamer-a.mp4", ...paired };
const said = speech(9, "on tam měl tracheotomii");
const shout = [loud(10.4), sound("shout", 10.3, 11.5)];
const joke = [...speech(5, "a on mi povídá"), ...speech(7, "to byla tvoje máma"), loud(8.6), sound("laugh", 8.6, 9.6)];
const clip = { id: "a", streamer: "streamer-a", createdAt: "2026-01-01" } as Clip;
/** He laughs from 4.5 to 9, talks from 14 to 21, and says one short thing at 25. */
const TALKS = [
    [4.5, 9],
    [14, 21],
    [25, 27.6],
] as const;
const lips = small.map((fact, index) =>
    fact.kind === "head" && TALKS.some(([from, to]) => fact.atSec >= from && fact.atSec < to)
        ? { ...fact, mouthOpen: index % 2 ? 0.4 : 0.1 }
        : fact
);
const turned = heads(0, 30, () => ({ x: 0.38, y: 0.3, width: 0.12, height: 0.25 })).map((fact) =>
    fact.kind === "head" ? { ...fact, yaw: fact.atSec >= 10 && fact.atSec < 12 ? 38 : 2 } : fact
);
const song = {
    name: "song.wav",
    startSec: 0,
    beatSec: 0.5,
    lengthSec: 30,
    hits: [4, 9, 13.5],
    beats: (start: number) =>
        Array.from({ length: 58 }, (_, index) => ({
            outSec: 0.2 + index * 0.5 - (start % 0.5),
            sourceSec: 0.2 + index * 0.5 - (start % 0.5),
            bar: index % 4 === 0,
        })).filter((beat) => beat.outSec >= 0),
    toOutput: (sourceSec: number) => sourceSec,
};
const check = { atSec: 10, claim: "x", verdict: "false" as const, source: "https://www.example.org/a" };
const before = {
    version: 1 as const,
    earlierMovie: "/movies/first.mp4",
    earlierFromSec: 2,
    fromSec: 0,
    seconds: 6,
    apartSec: 8040,
    source: { width: 1920, height: 1080 },
};
const gag = { version: 1, slug: "streamer-a", words: { gag: ["to je lag"] }, effects: {} } as never;
const wild = { mode: "wild" } as const;

export const CASES: Readonly<Record<string, EffectCase>> = {
    "face-over-game": { facts: [webcam, ...small] },
    "head-center": { facts: twoSpeakers },
    "wide-layout": {
        facts: [
            webcam,
            ...small,
            ...speech(16, "Tak to je konec."),
            sound("laugh", 17, 23),
            ...speech(23, "Jedeme dál."),
        ],
        context: { canvas: { width: 1920, height: 1080 }, format: "16x9" },
    },
    "square-layout": {
        facts: [webcam, ...small, ...speech(16, "Tak to je konec.")],
        context: { canvas: { width: 1080, height: 1080 }, format: "1x1" },
    },
    "whole-picture": { facts: [line(3, "Nahrát hru")] },
    "breathing-layout": {
        facts: [webcam, ...lips, ...moving(() => 5), sound("laugh", 4.5, 9)],
        look: { layout: "moving" },
        values: { least: [2, 8] },
    },
    "own-captions": {
        facts: [
            ...speech(2, "dneska budeme hrát novou mapu společně s kamarády večer", 0.8),
            line(2.4, "dneska budeme", { y: 0.8 }),
            line(4.4, "hrát novou mapu", { y: 0.8 }),
            line(6.4, "společně s kamarády", { y: 0.8 }),
        ],
    },
    "acting-captions": {
        facts: [
            // From second 8 on only one of the two still speaks.
            ...twoSpeakers,
            ...speech(5, "Tohle nejde. To přece nikdo nečekal, ani já ne."),
            ...speech(8.6, "Tak to jdeme znova."),
            loud(6.6),
            loud(1, 0),
            loud(20, 0),
        ],
        // captions-repair.test.ts: it needs a face that comes under the captions for a moment.
        elsewhere: ["steady"],
    },
    "punch-in": { facts: [...alone, sound("laugh", 12, 13.4)] },
    "slow-push": { facts: [...alone, ...speech(8, "a tak to celý skončilo no.")] },
    "freeze-frame": { facts: [...alone, ...said, ...shout] },
    "cut-out": { facts: [...alone, ...said, ...shout, cutOut] },
    "depth-move": { facts: [...alone, ...speech(8, "a tak to celý skončilo no"), cutOut], look: wild },
    "word-behind": { facts: [...alone, ...speech(9, "tak tohle je prostě KLAKSON kluci"), loud(10.3), cutOut] },
    "instant-replay": { facts: crash },
    "good-part": { facts: crash },
    "tell-it-short": {
        facts: [...alone, ...speech(2, "Mám nový stůl. Je drahý."), ...speech(20, "Je v něm nůž. Kupte.")],
        context: {
            told: {
                ...{ quote: "Je v něm nůž", quoteSec: 20, hook: null, context: "" },
                parts: [
                    { fromSec: 2, toSec: 5, role: "set-up" },
                    { fromSec: 20, toSec: 23, role: "pay-off" },
                ],
            },
        },
    },
    "reaction-first": { facts: [...alone, sound("laugh", 18, 20), loud(18.2, 4)] },
    rewind: {
        facts: [
            ...alone,
            ...speech(2, "tak jo kluci jedem."),
            ...speech(6, "já jsem nikdy nepil"),
            loud(7.6),
            sound("laugh", 7.6, 8.6),
        ],
    },
    "three-hooks": {
        facts: [
            ...speech(0, "Tohle je úplně normální začátek.", 0.5),
            ...speech(12, "To není možné.", 0.4),
            loud(20),
            loud(1, 9),
            spike(),
        ],
    },
    "speech-bubble": { facts: [...low, ...speech(5, "dnes to bude fakt velký průšvih kamaráde")] },
    "hook-text": { facts: alone, atSec: 0 },
    "dictionary-card": {
        facts: [...alone, ...said],
        effect: new DictionaryCard(() => [{ word: "tracheotomii", gloss: "otvor do průdušnice" }]),
    },
    "fact-check": { facts: [...alone, ...said], effect: new FactCheck(() => [check]) },
    "inner-voice": {
        facts: [...alone, ...said],
        effect: new InnerVoice(() => [{ atSec: 12, text: "Měl jsem mlčet." }]),
    },
    "excuse-counter": {
        facts: [...alone, ...speech(4, "kámo to je lag"), ...speech(10, "kámo")],
        effect: new ExcuseCounter(() => ({
            entry: entry("abc", [[100, "Kámo, kámo, kámo, kámo, kámo, kámo, kámo, kámo."]]),
            fromSec: 7200,
        })),
    },
    "running-gag": {
        facts: [...alone, ...speech(4, "kámo to je lag")],
        context: { streamer: gag },
        effect: new RunningGag(() => [entry("a", [[1, "No to je lag, jo."]])]),
    },
    "series-card": { facts: alone, context: { clip }, effect: new SeriesCard(() => [clip]) },
    "said-before": { facts: [...alone, ...speech(4, "já jsem nikdy nepil alkohol.")], atSec: 5 },
    "silence-meter": { facts: [...alone, ...speech(20, "a pak mi řekl že nic.")] },
    "unfinished-end": {
        facts: [...speech(8, "a víš co se stalo?"), ...speech(12, "on tam fakt spadl"), spike(), loud(15)],
    },
    "chat-punchline": { facts: [webcam, ...small, ...speech(8, "to není možné"), spike()] },
    "chat-storm": {
        look: wild,
        facts: [
            ...alone,
            spike(
                Array.from({ length: 40 }, (_, index) => ({
                    atSec: 10 + index * 0.1,
                    text: ["KEKW", "to ne", "já nemůžu", `číslo ${index}`][index % 4],
                }))
            ),
        ],
    },
    "mood-line": {
        facts: [...alone, ...Array.from({ length: 40 }, (_, index) => chatLine(10 + (index % 5) * 0.2, index, "xd"))],
        look: wild,
    },
    "vote-bar": {
        facts: [
            ...alone,
            ...Array.from({ length: 24 }, (_, index) => chatLine(5 + index * 0.25, index, index % 3 ? "1" : "2")),
        ],
    },
    "called-it": {
        facts: [
            ...alone,
            chatLine(3, 1, "to bude lítat peří"),
            chatLine(4, 2, "ten umře"),
            { ...spike(), fromSec: 20, toSec: 25 } as Fact,
        ],
    },
    "emote-rain": {
        facts: [
            ...alone,
            { kind: "emote-art", atSec: 8, name: "KEKW", file: "/cache/1.png", people: 12, uses: 9 },
            { kind: "emote-art", atSec: 20, name: "Pog", file: "/cache/2.png", people: 4, uses: 4 },
        ],
    },
    "score-change": { facts: [...alone, counter(1, "Zlato 315"), counter(6, "Zlato 320")] },
    "look-there": {
        facts: [...turned, ...moving((sec, column) => (column >= 12 && sec >= 9 && sec <= 13 ? 30 : 1))],
    },
    "game-interface": {
        facts: [...alone, ...[2, 8, 15, 20].flatMap((at) => speech(at, "ty vole to bylo něco"))],
        look: wild,
        values: { word: ["bylo"] },
    },
    "tracked-mark": {
        facts: [
            {
                kind: "tracked",
                fromSec: 4,
                toSec: 6,
                x: 0.3,
                y: 0.5,
                score: 0.8,
                keys: Array.from({ length: 30 }, (_, index) => ({
                    atSec: 4 + index / 15,
                    box: { x: 0.68 + index * 0.005, y: 0.45, width: 0.04, height: 0.1 },
                })),
            },
            webcam,
            ...small,
        ],
    },
    "small-thing": {
        facts: [
            webcam,
            ...small,
            ...speech(10, "a teď čtu že kongres smetl prezidentovo veto"),
            line(11, "Kongres smetl prezidentovo veto"),
        ],
    },
    "before-after": {
        facts: alone,
        effect: new BeforeAfter(() => ({ before, face: { box: PERSON, isWindow: false } })),
    },
    bleep: {
        facts: [...alone, ...speech(3, "co to je za kurva věc ty kokote jeden")],
        values: { sound: ["own"], file: ["quack.wav"] },
        elsewhere: ["letters", "instead", "sticker"],
    },
    "softer-scream": {
        facts: [
            ...alone,
            {
                ...{ kind: "signal", id: "scream", fromSec: 8, toSec: 9.4, peakSec: 8.5 },
                ...{ score: 0.8, sure: 0.9, say: "somebody screams" },
            },
        ],
    },
    "mouth-sticker": { facts: alone, atSec: 5 },
    "beat-cut": { facts: alone, context: { music: song }, look: { zooms: "many" } },
    "perfect-loop": {
        facts: [
            ...speech(4, "a tak to celý skončilo"),
            { kind: "loop", fromSec: 0, toSec: 20, difference: 1, usual: 30, step: 2 },
            { kind: "loop", fromSec: 2, toSec: 24, difference: 1, usual: 30, step: 2 },
        ],
    },
    "dramatic-stop": { facts: [...joke, sound("music", 2, 12)], context: { music: song } },
    "music-out": {
        facts: [
            sound("music", 2, 20),
            {
                kind: "voice",
                fromSec: 0,
                toSec: 30,
                file: "streamer-a.voice.m4a",
                music: { before: 0.9, after: 0.1 },
                speech: { before: 0.98, after: 0.97 },
                voiceDb: { before: -18, after: -19 },
                restDb: { before: -28, after: -60 },
            },
        ],
    },
    remix: {
        facts: [...[3, 6, 9].flatMap((at) => speech(at, "to není možné", 0.35)), ...speech(12, "a tak dál")],
        context: { permission: "Clip programme" },
    },
    "private-blur": {
        facts: [...alone, line(1, "alice@example.com"), line(8, "Heslo ostrava")],
        values: { words: ["heslo"] },
    },
    "cut-warning": {
        facts: speech(2, "Tohle je první věta. A tohle druhá. Potom ale", 1.5),
        context: { kept: [{ fromSec: 0, toSec: 15.5 }] },
    },
    "do-not-clip": { facts: speech(4, "todle mi nikdo neklipujte jo") },
    "music-warning": { facts: [sound("music", 0, 8), sound("music", 20, 22)] },
    "sponsor-warning": {
        facts: [...speech(4, "mám pro vás slevový kód a reklamu"), line(20, "Sponzor streamu")],
        values: { words: ["reklamu"], never: ["slevový"] },
    },
    "casino-warning": {
        facts: [line(4, "Kasino"), line(12, "Tipsport bonus"), line(20, "Sazka bonus")],
        values: { words: ["sazka"], never: ["tipsport"] },
    },
    "mail-warning": {
        facts: [line(9, "Inbox"), line(3, "Doručená pošta"), line(14, "Rozepsané zprávy")],
        values: { words: ["rozepsané"], never: ["inbox"] },
    },
    "other-faces": { facts: [0, 0.2, 0.4].flatMap((x) => heads(5, 6.4, () => ({ ...HEAD, x }))) },
    "two-sides": { facts: [webcam, ...small], context: { pair } },
    "call-split": { facts: [webcam, ...small], context: { pair } },
    "everyone-reacts": {
        facts: [webcam, ...small, loud(12)],
        context: { pair: { ...pair, more: [paired, { ...paired, offsetSec: 1 }] } },
    },
};
