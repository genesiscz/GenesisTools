import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { Vod } from "@app/video/clips/types";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { projectPathFor, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import {
    type Candidate,
    type CandidatesFile,
    candidatesFileSchema,
    movedToClipStart,
    saveCandidates,
} from "./candidates";
import { momentsOfCaptions } from "./caption-moments";
import { cutCaptions, parseJson3 } from "./captions";
import { chatPathOf, chatStamp, isCandidatesOutdated, ratedWith } from "./chat-load";
import { messagesOf } from "./chat-messages";
import { CHAT_DELAY_SEC, type ChatEvent, readChatEvents } from "./chat-signal";
import { locateCandidate } from "./cut";
import { dangerOf, dangerOfClip, dangerOfLines } from "./danger";
import { saveFacts } from "./facts";
import { findCandidates, mergeCandidates } from "./find";
import { findMoments } from "./find-score";
import { funnyLines } from "./funny-lines";
import { momentsOfHeatmap } from "./heatmap";
import { highlightsOf } from "./highlights";
import { cutPointsOf } from "./measure/cut-points";
import { type SignalsFile, saveSignals } from "./measure/results";
import { learnFrom, likedChance } from "./moment-learn";
import { finderLevel, UNRATED } from "./moment-level";
import { byStep, stepOf } from "./moment-order";
import { clipsDir } from "./paths";
import { addRangeCandidate } from "./range-candidate";
import * as recordingTrack from "./reader/recording-track";
import { mainReason, type Reason, type Why, whyFromWords } from "./reasons";
import { goodChat, isStaleChat, noteChatFile, noteRecording, readRecording } from "./recording";
import {
    factSentence,
    factsDuring,
    joinSignals,
    momentsOfSignals,
    nothingBecause,
    savedSignalMoments,
    signalsDuring,
    stillAt,
} from "./signal-moments";
import { SIGNALS, type SignalId } from "./signals";
import { Tracks } from "./signals/tracks";
import type { SignalSpan } from "./signals/types";
import { streamTitle } from "./stream-title";
import * as viewerClips from "./viewer-clips";
import { withoutStream } from "./viewer-moments";
import { wordMatcher } from "./words";

/** One calm message every 10 s from a small crowd, so there is a usual level to stand out from. */
function calmChat(toSec: number): ChatEvent[] {
    return Array.from({ length: toSec / 10 }, (_, i) => ({
        atSec: i * 10,
        who: `viewer${i % 7}`,
        text: "",
        kinds: [],
    }));
}

function burst(atSec: number, people: number, kinds: ChatEvent["kinds"]): ChatEvent[] {
    return Array.from({ length: people }, (_, i) => ({ atSec: atSec + i * 0.5, who: `fan${i}`, text: "", kinds }));
}

const run = (events: ChatEvent[], toSec = 3600) =>
    findMoments({
        events: events.sort((a, b) => a.atSec - b.atSec),
        loudness: null,
        fromSec: 0,
        toSec,
        baselineFromSec: 0,
        limit: 10,
    });

describe("find moments", () => {
    test("a burst of laughing people is a candidate with a reason", () => {
        const [best, ...rest] = run([...calmChat(3600), ...burst(1800, 14, ["laugh"])]);
        expect(rest).toEqual([]);
        expect(best.fromSec).toBeLessThanOrEqual(1780);
        expect(best.toSec).toBeGreaterThan(1810);
        expect(best.reasons[0]).toBe("14 people laughed in chat, usually nobody does");
        expect(best.why[0]).toMatchObject({ reason: "chat", signal: "chat-laugh", count: 14, say: best.reasons[0] });
        // The parts are the score, so a later question can say which of them a person drops.
        const parts = best.why.reduce((sum, part) => sum + part.score * part.weight, 0);
        expect(Math.abs(parts - best.score)).toBeLessThan(0.2);
        expect(best.reasons.at(-1)).toBe("no sound was measured, so chat alone decides");
    });

    test("a chat that reacts in several ways at once is a moment of the chat", () => {
        const mixed = [
            ...burst(1800, 2, ["laugh"]),
            ...burst(1802, 2, ["shock"]).map((event) => ({ ...event, who: `${event.who}-b` })),
            ...burst(1804, 1, ["hype"]).map((event) => ({ ...event, who: "bob" })),
        ];
        const [best] = run([...calmChat(3600), ...mixed]);
        expect(best.kind).toBe("chat");
        expect(best.why[0]).toMatchObject({ signal: "chat-reaction", count: 5 });
    });

    test("the parts of a moment that requests for a clip opened add up to its score", () => {
        const [steady] = run([...calmChat(3600), ...burst(1800, 2, ["clip"])]);
        expect(steady.why).toContainEqual(
            expect.objectContaining({ signal: "chat-clip", count: 2, score: 0.5, weight: 6 })
        );

        // Many of them at once are a reaction as well, which is a part of its own.
        const [many] = run([...calmChat(3600), ...burst(1800, 20, ["clip"])]);
        expect(many.why.map((part) => part.signal).slice(0, 2)).toEqual(["chat-clip", "chat-reaction"]);
        const parts = many.why.reduce((sum, part) => sum + part.score * part.weight, 0);
        expect(Math.abs(parts - many.score)).toBeLessThan(0.2);
    });

    test("a word said three times is not the whole title of the stream", () => {
        const called = 'they called it "wow wow wow"';
        expect(withoutStream(called, "wow great game")).toBe(called);
        expect(withoutStream('they called it "wow great game"', "wow great game")).toBeNull();
        expect(withoutStream(called, "")).toBe(called);
    });

    test("volume alone never opens a candidate", () => {
        expect(run([...calmChat(3600), ...burst(1800, 40, [])])).toEqual([]);
    });

    test("one person spamming counts once", () => {
        const spam = burst(1800, 30, ["laugh"]).map((event) => ({ ...event, who: "alice" }));
        expect(run([...calmChat(3600), ...spam])).toEqual([]);
    });

    test("a chat file is read without commands and bots, and dated earlier", () => {
        const dir = mkdtempSync(join(tmpdir(), "clips-chat-"));
        const path = join(dir, "chat.jsonl");
        const line = (name: string, text: string, offsetSec: number) =>
            SafeJSON.stringify({ offsetSec, type: "message", user: { id: name, name }, text, emotes: [] });
        writeFileSync(
            path,
            [line("alice", "XDDD to je hrozný", 100), line("bob", "!uptime", 101), line("nightbot", "kekw", 102)].join(
                "\n"
            )
        );

        try {
            expect(readChatEvents(path, wordMatcher())).toEqual([
                { atSec: 100 - CHAT_DELAY_SEC, who: "alice", text: "XDDD to je hrozný", kinds: ["laugh"] },
            ]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("of all commands only the wish for a clip is read", () => {
        const path = join(mkdtempSync(join(tmpdir(), "clips-chat-")), "chat.jsonl");
        const lines = ["!uptime", "!clip", "#clip", "!clipboard"].map((text, i) =>
            SafeJSON.stringify({ offsetSec: 100 + i, user: { name: `viewer-${i}` }, text })
        );
        writeFileSync(path, `${lines.join("\n")}\n`);

        expect(readChatEvents(path, wordMatcher({})).map(({ text, shown, kinds }) => [text, shown, kinds])).toEqual([
            ["!clip", "", ["clip"]],
            ["#clip", "", ["clip"]],
        ]);
    });

    test("a streamer's own words count and Czech spelling is folded", () => {
        expect(wordMatcher({ laugh: ["prdel"] }).kindsOf("PRDEL!", [])).toEqual(["laugh"]);
        expect(wordMatcher().kindsOf("Ježiši", [])).toEqual(["shock"]);
        expect(wordMatcher().kindsOf("ty vole!", [])).toEqual(["shock"]);
        expect(wordMatcher().kindsOf("tyvole", [])).toEqual(["shock"]);
        expect(wordMatcher({}, ["ty vole"]).kindsOf("ty vole", [])).toEqual([]);
        expect(wordMatcher().kindsOf("can somebody clip it", [])).toEqual(["clip"]);
        const own = { laugh: ["x.d cool"] };
        expect(wordMatcher(own).kindsOf("x.d cool", [])).toContain("laugh");
        expect(wordMatcher(own, ["x.d cool"]).kindsOf("x.d cool", [])).not.toContain("laugh");
    });

    test("a kept candidate stays when the search runs again", () => {
        const candidate = (id: string, fromSec: number, state: Candidate["state"]): Candidate => ({
            id,
            vodUrl: "https://www.twitch.tv/videos/1",
            fromSec,
            toSec: fromSec + 40,
            score: 5,
            reasons: [],
            why: [],
            state,
            level: UNRATED,
            danger: null,
        });
        const merged = mergeCandidates(
            [candidate("v-105", 105, "new")],
            [candidate("v-100", 100, "kept"), candidate("v-900", 900, "new")]
        );
        expect(merged.map((c) => [c.id, c.state])).toEqual([["v-100", "kept"]]);
    });

    describe("a new look after a person decided", () => {
        const moment = (fromSec: number, score: number, own: Partial<Candidate> = {}): Candidate => ({
            id: `kick-numbers-${fromSec}`,
            vodUrl: "https://kick.com/streamer-a/videos/1",
            fromSec,
            toSec: fromSec + 40,
            score,
            reasons: [],
            why: [],
            state: "new",
            level: UNRATED,
            danger: null,
            ...own,
        });
        const save = (candidates: Candidate[], recording = "kick-numbers") =>
            saveCandidates({
                version: 1,
                vod: {
                    id: recording,
                    url: "https://kick.com/streamer-a/videos/1",
                    site: "kick",
                    title: "streamer-a",
                    streamer: "streamer-a",
                    durationSec: 7200,
                    chat: null,
                },
                foundAt: "2026-01-01T00:00:00.000Z",
                candidates,
            }).candidates;
        const shown = (candidates: Candidate[]) => candidates.map((c) => [c.number, c.fromSec, c.state]);

        test("keeps every number, and the skipped moment stays where a person can take it back", () => {
            const first = save([moment(100, 9), moment(900, 7), moment(2000, 5)]);
            expect(shown(first)).toEqual([
                [1, 100, "new"],
                [2, 900, "new"],
                [3, 2000, "new"],
            ]);
            const skipped = save(first.map((c) => (c.number === 1 ? { ...c, state: "dropped" as const } : c)));
            // The next look starts two moments some seconds later, finds a better one and misses the skipped one.
            const second = save(mergeCandidates([moment(3000, 12), moment(912, 8), moment(1991, 5)], skipped));
            expect(shown(second)).toEqual([
                [4, 3000, "new"],
                [1, 100, "dropped"],
                [2, 912, "new"],
                [3, 1991, "new"],
            ]);
        });

        test("a moment that is gone takes its number with it", () => {
            const recording = "kick-numbers-gone";
            const [best] = save([moment(100, 9), moment(900, 7)], recording);
            save([best], recording);
            expect(shown(save([best, moment(5000, 6)], recording))).toEqual([
                [1, 100, "new"],
                [3, 5000, "new"],
            ]);
        });

        test("does not ask again about a part of a moment that was skipped", () => {
            const old = moment(100, 9, { toSec: 170, state: "dropped" });
            expect(mergeCandidates([moment(100, 9), moment(131, 4)], [old]).map((c) => c.state)).toEqual(["dropped"]);
        });
    });

    test("beside a chat the people decide, and without one the streamer does", () => {
        const at = (peakSec: number, score: number, reason: string) => ({
            fromSec: peakSec - 20,
            toSec: peakSec + 20,
            peakSec,
            score,
            kind: "laugh",
            reasons: [reason],
            why: whyFromWords([reason], { fromSec: peakSec, toSec: peakSec }).map((part) => ({ ...part, weight: 10 })),
        });
        const heard = [at(100, 8, "14 people laughed"), at(900, 6, "9 people laughed")];
        const shown = [at(95, 10, "he screams"), at(2000, 15, "he falls back")];
        const order = (hasChat: boolean) =>
            joinSignals({ heard, shown, hasChat }).map(({ score, reasons }) => [score, reasons.length]);

        expect(order(true)).toEqual([
            [10, 2],
            [6, 1],
            [4.5, 1],
        ]);
        // A scream that the chat outvoted counts as little in the reasons, so the card says "chat" and not "shout".
        const [first] = joinSignals({ heard, shown, hasChat: true });
        expect(first.why.map((part) => [part.reason, part.weight])).toEqual([
            ["chat", 10],
            ["shout", 2],
        ]);
        expect(mainReason(first.why)).toBe("chat");
        expect(order(false)).toEqual([
            [18, 2],
            [15, 1],
            [6, 1],
        ]);
        // One loud second is one reason, also when the level and a signal both noticed it.
        const loud = [
            at(100, 4, "the sound was much louder than usual"),
            at(900, 4, "the sound was louder than usual"),
        ];
        expect(joinSignals({ heard: loud, shown, hasChat: false }).map((m) => [m.peakSec, m.score])).toEqual([
            [2000, 15],
            [95, 10],
            [900, 4],
        ]);
    });

    describe("the moments of the signals", () => {
        const span = (peakSec: number, more: Partial<SignalSpan> = {}): SignalSpan => ({
            ...{ fromSec: peakSec - 2, toSec: peakSec + 2, peakSec, score: 1, sure: 0.8, say: "something" },
            ...more,
        });
        const peaksOf = (spans: Partial<Record<SignalId, SignalSpan[]>>) =>
            momentsOfSignals(
                {
                    vod: { id: "v", url: "", title: "", channel: "streamer-a", durationSec: 3000 },
                    signals: SIGNALS.map((signal) => ({
                        ...{ id: signal.id, title: signal.title, group: signal.group, reason: signal.reason },
                        ...{ version: 1, weight: signal.weight, missing: null, offBecause: signal.offBecause },
                        spans: spans[signal.id] ?? [],
                    })),
                },
                { fromSec: 0, toSec: 3000, limit: 10 }
            ).map(({ peakSec }) => peakSec);

        test("a smile and a hand on the face open nothing alone", () => {
            expect(peaksOf({ smile: [span(100)], "hand-face": [span(101)], "arms-up": [span(102)] })).toEqual([]);
            expect(peaksOf({ smile: [span(100)], loud: [span(101)] })).toEqual([101]);
        });

        test("answer somebody who found a moment in another way, and say when nobody measured", () => {
            expect(savedSignalMoments("kick-never-measured")).toBeNull();
            expect(signalsDuring("kick-never-measured", { fromSec: 0, toSec: 100 })).toBeNull();
            const vod = { id: "kick-measured", url: "", title: "", channel: "streamer-a", durationSec: 3000 };
            const spans = { laugh: [span(500)], smile: [span(503), span(900)] } as Partial<
                Record<string, SignalSpan[]>
            >;
            saveSignals(
                vod,
                ["voice", "faces"],
                SIGNALS.map((signal) => ({ signal, missing: null, spans: spans[signal.id] ?? [] }))
            );
            expect(savedSignalMoments("kick-measured")?.map(({ peakSec }) => peakSec)).toEqual([500]);
            expect(signalsDuring("kick-measured", { fromSec: 495, toSec: 510 })?.map(({ signal }) => signal)).toEqual([
                "laugh",
                "smile",
            ]);
            expect(signalsDuring("kick-measured", { fromSec: 600, toSec: 700 })).toEqual([]);
            expect(nothingBecause("kick-measured")).toBeNull();
        });

        test("say what happened when, for a sentence about a clip, and leave guesses out", () => {
            saveSignals(
                { id: "kick-facts", url: "", title: "", channel: "streamer-a", durationSec: 3000 },
                ["voice"],
                SIGNALS.map((signal) => ({
                    signal,
                    missing: null,
                    spans:
                        (
                            {
                                watching: [span(500, { fromSec: 0, toSec: 1000, say: "he watches something" })],
                                "fall-back": [span(521, { fromSec: 521, say: "he falls back in his chair" })],
                                scream: [span(510, { sure: 0.4, say: "somebody screams" })],
                                loud: [span(700)],
                            } as Partial<Record<string, SignalSpan[]>>
                        )[signal.id] ?? [],
                }))
            );
            const facts = factsDuring("kick-facts", { fromSec: 500, toSec: 530 });
            expect(facts?.map(factSentence)).toEqual(["he watches something", "he falls back in his chair, at 21 s"]);
        });

        test("a recording that shows only a poster has no moments and says why", () => {
            const poster = [span(0, { fromSec: 0, toSec: 2900 })];
            expect(
                peaksOf({ "still-picture": poster, loud: [span(500)], laugh: [span(900, { isHis: true })] })
            ).toEqual([]);
            expect(stillAt(undefined)(500)).toBe(false);
            saveSignals(
                { id: "twitch-poster", url: "", title: "", channel: "streamer-a", durationSec: 3000 },
                ["game"],
                SIGNALS.map((signal) => ({ signal, missing: null, spans: signal.id === "still-picture" ? poster : [] }))
            );
            expect(nothingBecause("twitch-poster")).toStartWith("Only a still picture");
        });

        test("name the places where one could cut", () => {
            const values = (at: (sec: number) => number) => Array.from({ length: 200 }, (_, i) => at(i / 2));
            const track = (name: string, at: (sec: number) => number, fromSec = 0) => ({
                ...{ name, fromSec, stepSec: 0.5, values: values(at) },
            });
            const tracks = new Tracks(100, [
                {
                    fromSec: 0,
                    toSec: 100,
                    tracks: [
                        track("speech", (sec) => (sec >= 30 && sec < 33 ? 0 : 0.9), -0.5),
                        track("cuts", (sec) => (sec === 50 || sec === 50.5 ? 1 : 0)),
                    ],
                },
            ]);
            const signals = [
                { id: "laugh", spans: [span(40), span(90)] },
                { id: "fall-back", spans: [span(60)] },
            ] as SignalsFile["signals"];
            expect(cutPointsOf({ signals }, tracks, { fromSec: 20, toSec: 80 })).toEqual({
                laughs: [{ fromSec: 38, toSec: 42 }],
                returns: [62],
                pauses: [{ fromSec: 30, toSec: 33 }],
                scenes: [50],
            });
        });

        test("stand in the list behind what people and words chose", () => {
            const moment = (signal: string, reason: Reason, more: Partial<Why> = {}) => ({
                ...{ fromSec: 0, toSec: 10, peakSec: 5, kind: signal, score: 10, reasons: [] },
                why: [{ signal, reason, score: 1, weight: 1, count: null, fromSec: 0, toSec: 10, say: "", ...more }],
            });
            expect(stepOf({ ...moment("laugh", "laugh"), told: {} })).toBe("told");
            expect(stepOf(moment("viewers-clipped", "viewers"))).toBe("viewers");
            expect(stepOf(moment("chat-shock", "chat"))).toBe("chat");
            // The curve of YouTube has parts of two minutes, so counted words can stand before it.
            expect(stepOf(moment("replayed", "viewers"))).toBe("seen");
            expect(stepOf(moment("league-of-legends-pentakill", "game"))).toBe("seen");
            expect(stepOf(moment("laugh", "laugh", { isHis: true }))).toBe("seen");
            expect(stepOf(moment("laugh", "laugh"))).toBe("heard");
            const weak = { ...moment("chat-shock", "chat"), score: 3 };
            const loud = { ...moment("loud", "sound"), score: 30 };
            expect([loud, weak].sort(byStep())).toEqual([weak, loud]);
            // He gave loud moments more dots than the app does, so his score decides between them.
            expect([weak, loud].sort(byStep(new Set(["sound"])))).toEqual([loud, weak]);
        });

        test("a slot machine makes no moment, a large win and his own laugh do", () => {
            const gambling = [span(1000, { fromSec: 1000, toSec: 2000 })];
            expect(peaksOf({ gambling, sing: [span(1100)], loud: [span(1100)], shout: [span(1200)] })).toEqual([]);
            expect(peaksOf({ gambling, laugh: [span(1300, { isHis: false }), span(1500, { isHis: true })] })).toEqual([
                1500,
            ]);
            expect(peaksOf({ gambling, "big-win": [span(1700)], loud: [span(2500)] })).toEqual([1700, 2500]);
        });
    });

    test("the peaks of the most replayed curve, without the intro", () => {
        const spans = Array.from({ length: 100 }, (_, i) => ({
            startSec: i * 10,
            endSec: (i + 1) * 10,
            value: i === 0 ? 1 : i === 50 ? 0.8 : 0.1,
        }));
        const moments = momentsOfHeatmap({ spans, durationSec: 1000, fromSec: 0, toSec: 1000, limit: 5 });
        expect(moments.map((m) => [m.fromSec, m.toSec])).toEqual([[483, 528]]);
    });
});

describe("captions", () => {
    const json3 = SafeJSON.stringify({
        events: [
            { tStartMs: 1000, dDurationMs: 4000, segs: [{ utf8: "ahoj" }, { utf8: " lidi", tOffsetMs: 500 }] },
            { tStartMs: 1500, dDurationMs: 10, aAppend: 1, segs: [{ utf8: "\n" }] },
            { tStartMs: 3000, dDurationMs: 2000, segs: [{ utf8: "jdeme" }, { utf8: " hrát", tOffsetMs: 700 }] },
        ],
    });

    test("automatic captions give each word its time and end where the next line starts", () => {
        const cut = cutCaptions({ lines: parseJson3(json3), fromSec: 1, toSec: 10, language: "cs" });
        expect(cut.segments.map((s) => [s.text, s.start, s.end])).toEqual([
            ["ahoj lidi", 0, 2],
            ["jdeme hrát", 2, 4],
        ]);
        expect(cut.segments[1].words?.map((w) => [w.word, w.start])).toEqual([
            ["jdeme", 2],
            ["hrát", 2.7],
        ]);
    });

    test("speaker marks, censored words and sound tags never reach the screen", () => {
        const marked = SafeJSON.stringify({
            events: [
                {
                    tStartMs: 1000,
                    dDurationMs: 2000,
                    segs: [{ utf8: ">> ahoj" }, { utf8: " [ __ ]", tOffsetMs: 400 }, { utf8: " lidi", tOffsetMs: 900 }],
                },
                { tStartMs: 3000, dDurationMs: 1000, segs: [{ utf8: "[Hudba]" }] },
            ],
        });
        const cut = cutCaptions({ lines: parseJson3(marked), fromSec: 0, toSec: 10, language: "cs" });
        expect(cut.text).toBe("ahoj lidi");
        expect(cut.segments[0].words?.map((w) => [w.word, w.start])).toEqual([
            ["ahoj", 1],
            ["lidi", 1.9],
        ]);
    });

    test("a site's emotes are no words on screen, and a message of emotes alone is left out", () => {
        const file = join(mkdtempSync(join(tmpdir(), "clips-chat-")), "chat.jsonl");
        const line = (offsetSec: number, text: string, emotes: string[]) =>
            SafeJSON.stringify({
                offsetSec,
                user: { name: "viewer1" },
                text,
                emotes: emotes.map((name) => ({ name })),
            });
        writeFileSync(file, `${line(10, "emojiDead", ["emojiDead"])}\n${line(11, "to ne emojiDead", ["emojiDead"])}\n`);
        const events = readChatEvents(file, wordMatcher());
        expect(messagesOf(events, 0, 30).map((message) => message.text)).toEqual(["to ne"]);
    });

    test("words outside the range are left out", () => {
        const cut = cutCaptions({ lines: parseJson3(json3), fromSec: 3.5, toSec: 6, language: "cs" });
        expect(cut.segments.map((s) => s.text)).toEqual(["hrát"]);
    });
});

describe("a range cut by hand", () => {
    test("is found again by its id, on a recording without a single candidate", () => {
        saveCandidates({
            version: 1,
            vod: {
                id: "youtube-abcdefghijk",
                url: "https://youtu.be/abcdefghijk",
                site: "youtube",
                title: "streamer-a",
                streamer: null,
                durationSec: 3600,
                chat: null,
            },
            foundAt: new Date().toISOString(),
            candidates: [],
        });
        const { id } = addRangeCandidate("youtube-abcdefghijk", 100, 130);
        expect(locateCandidate(id).candidate).toMatchObject({ fromSec: 100, toSec: 130 });
    });
});

describe("moments of a file with old places", () => {
    test("moves a decided viewer moment back by its clip, so it overlaps the one found again", () => {
        const kept = {
            id: "v-1047",
            vodUrl: "https://example.com/v",
            fromSec: 1047,
            toSec: 1094,
            peakSec: 1080,
            score: 3,
            reasons: [],
            why: [],
            kind: "clipped",
            clipped: { fromSec: 1047, toSec: 1094 },
            state: "kept" as const,
            level: UNRATED,
            danger: null,
        };
        const found = { ...kept, id: "v-1000", fromSec: 1000, toSec: 1047, peakSec: 1033, state: "new" as const };
        const merged = mergeCandidates([found], [movedToClipStart(kept)]);

        expect(merged.map(({ id, state, fromSec }) => [id, state, fromSec])).toEqual([["v-1047", "kept", 1000]]);
    });
});

describe("a chat that an older reader saved", () => {
    const id = "twitch-77";
    const url = "https://www.twitch.tv/videos/77";
    const vod = { id, url, site: "twitch" as const, title: "Night", streamer: null, durationSec: 60 };
    const chat = clipsDir("vods", id, "chat.jsonl");
    const rated = (made: Partial<CandidatesFile>) =>
        candidatesFileSchema.parse({
            version: 1,
            vod: { ...vod, chat },
            foundAt: "",
            placesVersion: 2,
            candidates: [],
            ...made,
        });
    const row = { file: "chat.jsonl", reader: "twitch-replay", version: 2, fromSec: 0, toSec: 60 };

    test("its moments are made again once, and never again when no source has a chat", () => {
        noteRecording({ id, url, site: "twitch", title: "Night" });
        writeFileSync(chat, "{}\n");
        // No row names the reader, so it was version 1, whose files have holes.
        expect(isStaleChat(vod, chat)).toBe(true);
        const partOf = { vod, dir: clipsDir("vods", id), durationSec: 20_000, fromSec: 9000, toSec: 9600 };
        // A part that is read again must not take the name of the whole chat.
        expect(basename(chatPathOf(partOf))).toBe("chat-5400-9600.jsonl");
        expect(isCandidatesOutdated(rated({ chatStamp: chatStamp(chat) }))).toBe(true);
        const again = rated(ratedWith({ ...vod, chat }));
        expect(again.chatStamp).toBeNull();
        expect(isCandidatesOutdated(again)).toBe(false);
        // The file was renamed by hand, and the moments that came from it still stand there.
        renameSync(chat, `${chat}.lossy`);
        expect(isCandidatesOutdated(rated({ chatStamp: "5:1" }))).toBe(true);
        // A list that names no chat says nothing about a reader, or it would be made again at each look.
        expect(isCandidatesOutdated(rated({ vod: { ...vod, chat: null } }))).toBe(false);
    });

    test("the new reader's chat rates the moments again, once", () => {
        writeFileSync(chat, "{}\n");
        noteChatFile(id, { ...row, file: "chat.jsonl.part" });
        noteChatFile(id, row);
        expect(readRecording(id)?.chat).toEqual([row]);
        expect(isStaleChat(vod, chat)).toBe(false);
        expect(isCandidatesOutdated(rated({ chatStamp: null }))).toBe(true);
        expect(isCandidatesOutdated(rated(ratedWith({ ...vod, chat })))).toBe(false);
    });

    test("nothing of a recording that the site took away is made again", () => {
        noteChatFile(id, { ...row, version: 1 });
        const old = rated({ chatStamp: chatStamp(chat), chatVersion: 1 });
        expect(isCandidatesOutdated(old)).toBe(true);
        noteRecording({ id, url, site: "twitch", title: "Night", goneAt: "2026-01-02T00:00:00.000Z" });
        expect(isCandidatesOutdated(old)).toBe(false);
        // Its chat with holes is all there is, so it still shows.
        expect(goodChat({ ...vod, chat })?.chatVersion).toBe(1);
    });
});

test("the title of a stream loses the commands that hang behind it, and nothing else", () => {
    const titles = {
        "Chill at the game, story done | !sub !donate (cards work now) !discord !alerts":
            "Chill at the game, story done",
        "LAST DAY !giveaway | ranked grind": "LAST DAY | ranked grind",
        "!sub !discord": "!sub !discord",
        "What? No way!! 50 % done · part 2": "What? No way!! 50 % done | part 2",
        "Wow!Really": "Wow!Really",
    };

    for (const [raw, shown] of Object.entries(titles)) {
        expect(streamTitle(raw)).toBe(shown);
    }
});

describe("captions whose lines overlap", () => {
    test("no word ends before it starts, and none runs into the next line", () => {
        const line = (tStartMs: number, offsets: number[]) => ({
            tStartMs,
            dDurationMs: 5000,
            segs: offsets.map((tOffsetMs, place) => ({ utf8: `w${place} `, tOffsetMs })),
        });
        const events = [line(1000, [0, 2000, 3000]), line(2500, [0, 500])];
        const [first] = parseJson3(SafeJSON.stringify({ events }, { strict: true }));
        expect(first.endSec).toBe(2.5);

        for (const { start, end } of first.words ?? []) {
            expect(end).toBeGreaterThanOrEqual(start);
            expect(end).toBeLessThanOrEqual(Math.max(start, 2.5));
        }
    });
});

describe("the edges of a proposed moment", () => {
    test("a video whose length is no whole second gives no moment past its end", () => {
        const spans = [0.1, 1, 0.1].map((value, index) => ({ startSec: 2 + index * 2, endSec: 4 + index * 2, value }));
        const range = { durationSec: 10.6, fromSec: 0, toSec: 10.6, limit: 5 };
        expect(momentsOfHeatmap({ spans, ...range }).map(({ toSec }) => toSec)).toEqual([10.6]);
        const captions = { marks: [5], lines: [], language: "cs" };
        expect(momentsOfCaptions({ captions, loudness: null, ...range }).map(({ toSec }) => toSec)).toEqual([10.6]);
    });

    test("a moment from the chat and the sound ends inside what was searched", () => {
        const found = run([...calmChat(3600), ...burst(3590, 14, ["laugh"])], 3600.6);
        expect(found.length).toBeGreaterThan(0);
        expect(Math.max(...found.map(({ toSec }) => toSec))).toBeLessThanOrEqual(3600.6);
    });

    test("of two laughs close together the stronger one gives the second and the words", () => {
        const span = (peakSec: number, score: number, say: string): SignalSpan => ({
            ...{ fromSec: peakSec - 1, toSec: peakSec + 1, peakSec, score, sure: 0.8, say },
        });
        const spans: Partial<Record<SignalId, SignalSpan[]>> = {
            laugh: [span(100, 0.8, "a short laugh"), span(105, 1, "a long laugh")],
            loud: [span(105, 1, "loud")],
        };
        const found = momentsOfSignals(
            {
                vod: { id: "v", url: "", title: "", channel: "streamer-a", durationSec: 3000 },
                signals: SIGNALS.map((signal) => ({
                    ...{ id: signal.id, title: signal.title, group: signal.group, reason: signal.reason },
                    ...{ version: 1, weight: signal.weight, missing: null, offBecause: signal.offBecause },
                    spans: spans[signal.id] ?? [],
                })),
            },
            { fromSec: 0, toSec: 3000, limit: 10 }
        );
        expect(found.map(({ peakSec }) => peakSec)).toEqual([105]);
    });

    test("a list that comes back without its numbers keeps the ones that were given", () => {
        const moment = (id: string, fromSec: number): Candidate => ({
            ...{ id, vodUrl: "https://kick.com/streamer-a/videos/x", fromSec, toSec: fromSec + 30 },
            ...{ score: 1, reasons: [], why: [], state: "new", level: UNRATED, danger: null },
        });
        const file = {
            version: 1 as const,
            vod: {
                ...{ id: "kick-renumber", url: "https://kick.com/streamer-a/videos/x", site: "kick" as const },
                ...{ title: "t", streamer: "streamer-a", durationSec: 600, chat: null },
            },
            foundAt: "2026-01-01",
            candidates: [moment("a", 10), moment("b", 100)],
        };
        saveCandidates(file);
        const again = saveCandidates({ ...file, candidates: [moment("b", 100), moment("a", 10)] });
        expect(again.candidates.map(({ id, number }) => [id, number])).toEqual([
            ["b", 2],
            ["a", 1],
        ]);
    });
});

describe("a marker between two timed words", () => {
    test("ends the word before it", () => {
        const segs = [
            { utf8: "one ", tOffsetMs: 0 },
            { utf8: "[ __ ] ", tOffsetMs: 1000 },
            { utf8: "two", tOffsetMs: 3000 },
        ];
        const events = [{ tStartMs: 1000, dDurationMs: 5000, segs }];
        const [first] = parseJson3(SafeJSON.stringify({ events }, { strict: true }));
        expect(first.words?.map(({ end }) => end)).toEqual([2, 6]);
    });
});

test("a mark after the asked range gives no moment", () => {
    const captions = { marks: [15], lines: [], language: "cs" };
    const asked = { durationSec: 100, fromSec: 0, toSec: 10, limit: 5 };
    expect(momentsOfCaptions({ captions, loudness: null, ...asked })).toEqual([]);
});

describe("a second that may not be a moment", () => {
    test("takes no place under the limit", () => {
        const events = [...calmChat(3600), ...burst(900, 16, ["laugh"]), ...burst(2400, 12, ["laugh"])].sort(
            (a, b) => a.atSec - b.atSec
        );
        const input = { events, loudness: null, fromSec: 0, toSec: 3600, baselineFromSec: 0, limit: 1 };
        const [best] = findMoments(input);
        const next = findMoments({ ...input, isLeftOut: (atSec) => atSec === best.peakSec });
        expect(next).toHaveLength(1);
        expect(next[0].peakSec).not.toBe(best.peakSec);
    });
});

describe("a search by words", () => {
    test("asks for no clips of viewers", async () => {
        const folder = mkdtempSync(join(tmpdir(), "clips-by-words-"));
        const before = env.tools.getHome();
        env.testing.set("GENESIS_TOOLS_HOME", folder);
        const vod = {
            ...{ id: "2700000001", title: "Night", channel: "streamer-a", durationSec: 600, live: false },
            ...{ provider: "twitch", site: "twitch", pageUrl: "https://www.twitch.tv/videos/2700000001" },
            startedAt: null,
        };
        const spies = [
            spyOn(CLIP_PROVIDERS.twitch, "fetchVod").mockResolvedValue(vod as unknown as Vod),
            spyOn(CLIP_PROVIDERS.twitch, "refusal").mockResolvedValue(null),
            spyOn(recordingTrack, "trackOf").mockResolvedValue(null as never),
        ];
        const viewers = spyOn(viewerClips, "readViewerClips").mockRejectedValue(new Error("not asked"));

        try {
            const url = "https://www.twitch.tv/videos/2700000001";
            await findCandidates({ url, by: "words", sound: false, limit: 5 });
            expect(viewers).not.toHaveBeenCalled();
        } finally {
            for (const spy of [...spies, viewers]) {
                spy.mockRestore();
            }

            env.testing.set("GENESIS_TOOLS_HOME", before);
            rmSync(folder, { recursive: true, force: true });
        }
    });
});

const part = (signal: string, reason: Reason, score: number): Why => ({
    ...{ signal, reason, score, weight: 10, count: null, fromSec: 0, toSec: 5, say: signal },
});

describe("what a person taught about the moments", () => {
    const laugh = part("chat-laugh", "chat", 1);
    const surprise = part("chat-shock", "chat", 1);

    test("a laugh that was liked stands before a surprise that was not, and few answers teach nothing", () => {
        const examples = Array.from({ length: 8 }, () => [
            { why: [laugh], level: "good" as const },
            { why: [surprise], level: "low" as const },
        ]).flat();
        const model = learnFrom(examples);

        expect(model && likedChance(model, [laugh]) > likedChance(model, [surprise])).toBe(true);
        expect(learnFrom(examples.slice(0, 4))).toBeNull();
    });

    test("the level of the finder says what was heard, and a scream is a loud cry", () => {
        const why = [part("scream", "shout", 0.9), laugh];

        expect(highlightsOf(why)).toEqual(["laugh", "cry"]);
        expect(finderLevel({ why, score: 20, reasons: ["9 people laughed"] })).toMatchObject({
            is: "top",
            by: "finder",
            say: "a laugh and a loud cry: 9 people laughed",
        });
    });
});

describe("funny lines", () => {
    const lines = [
        { fromSec: 10, toSec: 12, text: "the pancake stole my bicycle." },
        { fromSec: 30, toSec: 32, text: "now we drive to the harbour." },
    ];

    test("the sentence just before a laugh is the line, and one far from any laugh is not", () => {
        expect(funnyLines({ lines, laughs: [{ atSec: 13, by: "voice" }] })).toMatchObject([
            { fromSec: 10, by: "voice" },
        ]);
        expect(funnyLines({ lines, laughs: [{ atSec: 25, by: "voice" }] })).toEqual([]);
    });

    test("a line that two people write back in the chat is one too", () => {
        const messages = ["alice", "bob"].map((who) => ({ atSec: 35, who, text: "drive to the harbour haha" }));

        expect(funnyLines({ lines, laughs: [], messages })).toMatchObject([{ fromSec: 30, by: "echo" }]);
    });
});

describe("danger", () => {
    test("a slur inside music is red, masked and placed in the song; a song without one stays unchecked", () => {
        const music = [{ fromSec: 0, toSec: 20 }];
        const red = dangerOf({ words: [{ atSec: 4, text: "nigga" }], music });
        const unchecked = dangerOf({ words: [{ atSec: 4, text: "harbour" }], music });

        expect(red).toMatchObject({ level: "red", marks: [{ atSec: 4, where: "song" }] });
        expect(red?.say).not.toContain("nigga");
        expect(unchecked).toMatchObject({ level: "unknown", marks: [] });
        expect(dangerOf({ words: [{ atSec: 4, text: "fuck" }] })).toBeNull();
    });

    test("a word on screen that stands against a comma or a slash is still found", () => {
        const screen = [{ atSec: 4, text: "hello,nigga" }];

        expect(dangerOf({ words: [], screen })).toMatchObject({ level: "red", marks: [{ where: "screen" }] });
    });

    test("a word of a caption line that lies before the moment is not a word of the moment", () => {
        const line = { fromSec: 0, toSec: 10, text: "nigga and then the harbour", turns: 0, startsTurn: false };
        const lines = [{ ...line, hidden: 0, marks: [], words: null }];

        expect(dangerOfLines(lines, { fromSec: 0, toSec: 10 }, null)).toMatchObject({ level: "red" });
        expect(dangerOfLines(lines, { fromSec: 8, toSec: 12 }, null)).toBeNull();
    });

    test("a word that the edit mutes is not said any more", () => {
        const movie = join(mkdtempSync(join(tmpdir(), "clips-danger-")), "clip.mp4");
        writeFileSync(movie, "");
        const source = { width: 1920, height: 1080, canvas: { width: 1080, height: 1920 } };
        const project = wholeProject({ video: movie, durationUs: 10_000_000, ...source });
        writeProject(projectPathFor(movie), project);
        const word = { kind: "word" as const, fromSec: 4, toSec: 4.4, text: "nigga", estimated: false };
        saveFacts({ version: 1, movie, durationSec: 10, sensors: [], facts: [word] });

        expect(dangerOfClip({ movie, streamer: null })?.level).toBe("red");

        const mutedRanges = [{ id: "a", startUs: 3_900_000, endUs: 4_500_000 }];
        writeProject(projectPathFor(movie), {
            ...project,
            audio: {
                ...project.audio,
                lanes: [{ id: "movie-0", source: "movie", offsetMs: 0, muted: false, volume: 1, mutedRanges }],
            },
        });

        expect(dangerOfClip({ movie, streamer: null })).toBeNull();
    });

    test("a word on screen that the edit covers is not read any more", () => {
        const movie = join(mkdtempSync(join(tmpdir(), "clips-danger-")), "clip.mp4");
        writeFileSync(movie, "");
        const source = { width: 1920, height: 1080, canvas: { width: 1080, height: 1920 } };
        const project = wholeProject({ video: movie, durationUs: 10_000_000, ...source });
        writeProject(projectPathFor(movie), project);
        const box = { x: 0.2, y: 0.2, width: 0.2, height: 0.05 };
        const line = { kind: "screen-text" as const, atSec: 4, box, text: "nigga" };
        saveFacts({ version: 1, movie, durationSec: 10, sensors: [], facts: [line] });
        const cover = { id: "r", startUs: 3_000_000, endUs: 6_000_000, x: 0.1, y: 0.1, width: 0.4, height: 0.2 };
        const danger = (style: "blur" | "spotlight") => {
            writeProject(projectPathFor(movie), { ...project, redactions: [{ ...cover, style }] });
            return dangerOfClip({ movie, streamer: null });
        };

        expect(danger("spotlight")).toMatchObject({ level: "red", marks: [{ where: "screen" }] });
        expect(danger("blur")).toBeNull();
    });
});

describe("the end of a long moment", () => {
    test("a late reaction after an early peak stays inside the moment", () => {
        const events: ChatEvent[] = [
            [1000, 30],
            [1026, 6],
            [1050, 6],
        ].flatMap(([atSec, people]) =>
            Array.from({ length: people }, (_, who) => ({
                atSec,
                who: `viewer-${atSec}-${who}`,
                text: "haha",
                kinds: ["laugh" as const],
            }))
        );
        const range = { fromSec: 0, toSec: 3000, baselineFromSec: 0 };
        const [moment] = findMoments({ events, loudness: null, ...range, limit: 1 });

        expect(moment.toSec).toBeGreaterThanOrEqual(1060);
        expect(moment.toSec - moment.fromSec).toBeLessThanOrEqual(120);
    });
});
