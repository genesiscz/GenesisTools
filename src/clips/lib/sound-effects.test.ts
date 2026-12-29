import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    applyOp,
    type EditProject,
    outputDurationUs,
    outputTimeOf,
    wholeProject,
} from "@genesiscz/utils/recording-editor/project";
import { cutCaptions, parseJson3 } from "./captions";
import { fights } from "./claims";
import { withinBudget } from "./director";
import { editMusic, playedBeats, playedOnceUs, scanEditMusic } from "./edit-music";
import { actingCaptions } from "./effects/acting-captions";
import { beatCut, bestStart } from "./effects/beat-cut";
import { bleep } from "./effects/bleep";
import { dramaticStop } from "./effects/dramatic-stop";
import { musicOut } from "./effects/music-out";
import { perfectLoop } from "./effects/perfect-loop";
import { refrainOf, remix } from "./effects/remix";
import { rewind } from "./effects/rewind";
import type { Fact } from "./facts";
import { loopPairs } from "./loop-frames";
import type { runNativeScan } from "./native-scan";
import { valueReader } from "./params";
import type { Proposal } from "./proposals";
import { ensureSounds, soundNamed, soundPath, soundSeconds } from "./sounds";
import { swearLevel } from "./swears";
import { contextWith, factsWith, heads, SOURCE, speech } from "./test-facts";
import { leavesTrace } from "./trace";

const FOLDER = mkdtempSync(join(tmpdir(), "clips-sound-"));
const VIDEO = join(FOLDER, "streamer-a.mp4");
writeFileSync(join(FOLDER, "streamer-a.voice.m4a"), "voice");
writeFileSync(join(FOLDER, "song.wav"), "music");

const MOVIE = wholeProject({ video: VIDEO, durationUs: 30_000_000, ...SOURCE });
/** A new object for each operation: it remembers the ids of the items that the operation made. */
const newFacts = () => ({ audioFacts: { movieTracks: 1, mixedFrom: [] } });
const withMusic = applyOp(MOVIE, { op: "music", file: join(FOLDER, "song.wav") }, newFacts());
const accepted = (proposal: Pick<Proposal, "ops">, edit: EditProject = MOVIE) => {
    ensureSounds(proposal.ops);
    return proposal.ops.reduce(
        (now, op) =>
            applyOp(now, op, {
                ...newFacts(),
                ...(op.op === "voiceover" ? { voiceoverDurationUs: Math.round(soundSeconds(op.file) * 1e6) } : {}),
            }),
        edit
    );
};
const loud = (atSec: number, z = 5): Fact => ({ kind: "loudness", atSec, z });
const music = (fromSec: number, toSec: number, score = 0.9): Fact => ({
    kind: "sound",
    label: "music",
    fromSec,
    toSec,
    score,
});
const laugh = (fromSec: number): Fact => ({ kind: "sound", label: "laugh", fromSec, toSec: fromSec + 1, score: 0.8 });
const HEAD = { x: 0.42, y: 0.25, width: 0.16, height: 0.35 };

describe("music out, voice in", () => {
    const voice: Fact = {
        kind: "voice",
        fromSec: 0,
        toSec: 30,
        file: "streamer-a.voice.m4a",
        music: { before: 0.9, after: 0.1 },
        speech: { before: 0.98, after: 0.97 },
        voiceDb: { before: -18, after: -19 },
        restDb: { before: -28, after: -60 },
    };

    test("the voice file takes the place of the movie's sound, and an empty name brings it back", () => {
        const [proposal] = musicOut.propose(factsWith([music(2, 14), voice]), contextWith());
        expect(proposal.reason).toContain("about 12 s");
        expect(proposal.reason).toContain("90 % before and 10 % after");
        expect(proposal.reason).toContain("32 dB quieter");
        const edit = accepted(proposal);
        expect(edit.audio.lanes?.[0]).toMatchObject({ id: "movie-0", track: 0, file: "streamer-a.voice.m4a" });
        expect(leavesTrace(proposal.ops, edit)).toBe(true);
        const back = applyOp(edit, { op: "audioLane", id: "movie-0", file: "", name: "" }, newFacts());
        expect(back.audio.lanes?.[0]).not.toHaveProperty("file");
        expect(leavesTrace(proposal.ops, back)).toBe(false);
    });

    test("nothing for a clip without music, with music left over or with a voice that got lost", () => {
        const none = (...facts: Fact[]) => expect(musicOut.propose(factsWith(facts), contextWith())).toEqual([]);
        none(voice);
        none(music(2, 14));
        none(music(2, 14), { ...voice, music: { before: 0.9, after: 0.7 } });
        none(music(2, 14), { ...voice, speech: { before: 0.98, after: 0.6 } });
    });

    test("a file that is not there is refused", () => {
        expect(() => applyOp(MOVIE, { op: "audioLane", id: "movie-0", file: "other.m4a" }, newFacts())).toThrow(
            "not beside"
        );
    });
});

describe("swear words", () => {
    test("the list knows the forms and leaves ordinary words alone", () => {
        for (const word of [
            "kurva",
            "Zkurvenej,",
            "píčo!",
            "pičovina",
            "nejebe",
            "vyjebaný",
            "mrdka",
            "zmrd",
            "kokote",
            "čurák",
            "pizda",
        ]) {
            expect([word, swearLevel(word)]).toEqual([word, "strong"]);
        }

        for (const word of ["debile", "hovno", "prdele", "kretén", "sere", "srát", "nasraný"]) {
            expect([word, swearLevel(word)]).toEqual([word, "mild"]);
        }

        for (const word of [
            "smrdí",
            "mrd.",
            "opice",
            "píce",
            "spící",
            "špička",
            "šipičku",
            "knihovny",
            "sranda",
            "srdce",
            "sraz",
            "serie",
            "piknik",
            "jezero",
            "kurz",
        ]) {
            expect([word, swearLevel(word)]).toEqual([word, undefined]);
        }

        expect(swearLevel("bagr", ["bagr"])).toBe("strong");
    });

    const facts = factsWith([...heads(0, 30, () => HEAD), ...speech(3, "co to je za kurva věc ty kokote jeden")]);

    test("each word is one of its own: silence, a sound of its length, and a bar that goes with the head", () => {
        const found = bleep.propose(facts, contextWith());
        expect(found.map(({ id, momentSec }) => [id, momentSec])).toEqual([
            ["bleep-42", 4.2],
            ["bleep-51", 5.1],
        ]);
        const edit = accepted({ ops: found.flatMap(({ ops }) => ops) });
        expect(edit.audio.lanes?.[0].mutedRanges).toHaveLength(2);
        expect(edit.audio.voiceovers?.map((clip) => clip.atUs / 1e6)).toEqual([4.13, 5.03]);
        const [first] = edit.audio.lanes?.[0].mutedRanges ?? [];
        expect(first).toMatchObject({ startUs: 4_130_000, endUs: 4_570_000 });

        const values = valueReader(() => [{ sound: "silence", picture: "bar" }]);
        const barred = accepted(bleep.propose(facts, contextWith({ values }))[0]);
        expect(barred.audio.voiceovers ?? []).toEqual([]);
        const [box] = barred.redactions ?? [];
        // The bar lies on the lower part of the face, inside its width.
        expect(box.y).toBeGreaterThan(HEAD.y + HEAD.height * 0.6);
        expect(box.y + box.height).toBeLessThan(HEAD.y + HEAD.height);
    });

    test("estimated times give a wider sound and the reason says it; what somebody muted is not offered again", () => {
        const guessed = factsWith(
            facts.facts.map((fact) => (fact.kind === "word" ? { ...fact, estimated: true } : fact))
        );
        const [proposal] = bleep.propose(guessed, contextWith());
        expect(proposal.reason).toContain("estimated");
        expect(proposal.atSec).toBeCloseTo(4.2 - 0.35);
        expect(bleep.propose(facts, contextWith({ muted: [{ fromSec: 4, toSec: 6 }] }))).toEqual([]);
    });

    test("a caption does not write what the sound hides", () => {
        const textsOf = (context: Parameters<typeof actingCaptions.propose>[1]) =>
            actingCaptions
                .propose(facts, context)
                .flatMap((item) => item.ops)
                .flatMap((op) => (op.op === "text" ? [op.text] : []))
                .join(" ");
        expect(textsOf(contextWith())).toContain("kurva");
        const hidden = textsOf(contextWith({ muted: [{ fromSec: 4.13, toSec: 4.57 }] }));
        expect(hidden).toContain("k••••");
        expect(hidden).not.toContain("kurva");
        expect(hidden).toContain("kokote");
    });

    test("the place of a word that YouTube took out is kept with its time", () => {
        const track = {
            events: [
                {
                    tStartMs: 10_000,
                    dDurationMs: 3000,
                    segs: [
                        { utf8: "co" },
                        { utf8: " ti", tOffsetMs: 300 },
                        { utf8: " [ __ ]", tOffsetMs: 600 },
                        { utf8: " je", tOffsetMs: 1100 },
                    ],
                },
                { tStartMs: 14_000, dDurationMs: 1000, segs: [{ utf8: "[ __ ]" }] },
            ],
        };
        const cut = cutCaptions({
            lines: parseJson3(SafeJSON.stringify(track, { strict: true })),
            fromSec: 9,
            toSec: 20,
            language: "cs",
        });
        expect(cut.text).toBe("co ti je");
        expect(cut.censored).toEqual([
            { start: 1.6, end: 2.1, estimated: false },
            { start: 5, end: 6, estimated: false },
        ]);
        const [proposal] = bleep.propose(
            factsWith([{ kind: "censored", fromSec: 1.6, toSec: 2.1, estimated: false }]),
            contextWith()
        );
        expect(proposal.reason).toContain("YouTube has taken it out of its captions");
    });
});

describe("the sounds", () => {
    /** Zero crossings a second, halved: the pitch of a clean tone. */
    const pitch = (samples: Float32Array) => {
        let crossings = 0;

        for (let index = 1; index < samples.length; index++) {
            crossings += samples[index - 1] < 0 !== samples[index] < 0 ? 1 : 0;
        }

        return crossings / 2 / (samples.length / 48_000);
    };

    test("each has its length and its level, starts and ends silent, and is the same twice", () => {
        for (const name of ["bleep-400", "duck-400", "horn-400", "scratch-1000"]) {
            const samples = soundNamed(name);
            expect(samples.length).toBe(Number(name.split("-")[1]) * 48);
            const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
            expect(peak).toBeGreaterThan(0.25);
            expect(peak).toBeLessThanOrEqual(0.55);
            expect(Math.abs(samples[0])).toBeLessThan(0.01);
            expect(Math.abs(samples.at(-1) ?? 1)).toBeLessThan(0.05);
            expect(soundNamed(name)).toEqual(samples);
        }

        expect(pitch(soundNamed("bleep-400"))).toBeCloseTo(1000, -1);
        expect(() => soundNamed("applause-400")).toThrow("No sound effect");
    });

    test("only a sound of ours that an operation plays is written", () => {
        const file = soundPath("bleep", 0.4);
        ensureSounds([
            { op: "voiceover", at: 1, file },
            { op: "voiceover", at: 2, file: join(FOLDER, "mine.wav") },
        ]);
        expect(readFileSync(file).length).toBe(44 + 400 * 48 * 2);
        expect(existsSync(join(FOLDER, "mine.wav"))).toBe(false);
        expect(soundSeconds(file)).toBe(0.4);
    });
});

describe("dramatic stop", () => {
    const story = [...speech(5, "a on mi povídá"), ...speech(7, "to byla tvoje máma"), loud(8.6), laugh(8.6)];

    test("the clip's own music stops in the breath before the punchline", () => {
        const [proposal] = dramaticStop.propose(factsWith([...story, music(2, 12)]), contextWith());
        expect(proposal.reason).toContain('"to byla tvoje máma"');
        expect(proposal.ops).toEqual([{ op: "audioMute", id: "movie-0", from: 6.24, to: 6.96 }]);
        expect(leavesTrace(proposal.ops, accepted(proposal))).toBe(true);
    });

    test("new music is silent until the words are over", () => {
        const context = contextWith({ music: editMusic(VIDEO, withMusic) });
        const [proposal] = dramaticStop.propose(factsWith(story), context);
        expect(proposal.ops).toEqual([{ op: "audioMute", id: "music", from: 6.24, to: 8.2 }]);
        expect(
            accepted(proposal, withMusic).audio.lanes?.find((lane) => lane.id === "music")?.mutedRanges
        ).toHaveLength(1);
    });

    test("nothing without music, without a breath or with guessed times", () => {
        const guessed = story.map((fact) => (fact.kind === "word" ? { ...fact, estimated: true } : fact));
        const rushed = [...speech(5, "a on mi povídá to byla tvoje máma", 0.4), loud(8.6)];
        expect(dramaticStop.propose(factsWith(story), contextWith())).toEqual([]);
        expect(dramaticStop.propose(factsWith([...rushed, music(2, 12)]), contextWith())).toEqual([]);
        expect(dramaticStop.propose(factsWith([...guessed, music(2, 12)]), contextWith())).toEqual([]);
    });
});

describe("rewind", () => {
    const facts = factsWith([
        ...speech(2, "tak jo kluci jedem."),
        ...speech(6, "já jsem nikdy nepil"),
        loud(7.6),
        laugh(7.6),
    ]);

    test("runs back to the start of the sentence, frame by frame, and plays it again", () => {
        const [proposal] = rewind.propose(facts, contextWith());
        expect(proposal.reason).toContain('"já jsem nikdy nepil"');
        const edit = accepted(proposal);
        const back = edit.clips.filter((clip) => clip.speed < 1);
        expect(edit.clips).toHaveLength(17);
        expect(back).toHaveLength(14);
        expect(back.every((clip, index) => index === 0 || clip.fromUs < back[index - 1].fromUs)).toBe(true);
        expect(back.at(-1)?.fromUs).toBe(5_920_000);
        // About one second of rewind and the sentence once more.
        const longer = (outputDurationUs(edit) - outputDurationUs(MOVIE)) / 1e6;
        expect(longer).toBeCloseTo(0.97 + proposal.atSec - 5.92, 1);
        // The scratch starts with the first frame that runs back.
        const at = outputTimeOf(edit, edit.audio.voiceovers?.[0].atUs ?? 0) ?? 0;
        expect(proposal.atSec * 1e6 - at).toBeLessThanOrEqual(21_000);
    });

    test("a reaction to a picture is a replay and no rewind", () => {
        expect(rewind.propose(factsWith([...speech(2, "tak jo"), loud(7.6), laugh(7.6)]), contextWith())).toEqual([]);
    });
});

describe("music that plays once", () => {
    /** `seconds` of silence, written by hand: 8000 samples of one byte a second. */
    function silence(name: string, seconds: number): string {
        const data = seconds * 8000;
        const header = Buffer.alloc(44);
        header.write("RIFF", 0);
        header.writeUInt32LE(36 + data, 4);
        header.write("WAVEfmt ", 8);
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(1, 20);
        header.writeUInt16LE(1, 22);
        header.writeUInt32LE(8000, 24);
        header.writeUInt32LE(8000, 28);
        header.writeUInt16LE(1, 32);
        header.writeUInt16LE(8, 34);
        header.write("data", 36);
        header.writeUInt32LE(data, 40);
        const file = join(FOLDER, name);
        writeFileSync(file, Buffer.concat([header, Buffer.alloc(data, 128)]));
        return file;
    }

    test.skipIf(!Bun.which("ffprobe"))("is heard for as long as its file goes on from where it starts", async () => {
        const file = silence("short.wav", 2);
        const played = (change: object) => playedOnceUs(VIDEO, applyOp(MOVIE, { op: "music", file, ...change }));
        expect(await played({ loop: false })).toBe(2_000_000);
        expect(await played({ loop: false, startMs: 500 })).toBe(1_500_000);
        // The app starts it half a second before its end at the latest.
        expect(await played({ loop: false, startMs: 5000 })).toBe(500_000);
        expect(await played({})).toBeUndefined();
        silence("short.wav", 3);
        expect(await played({ loop: false })).toBe(3_000_000);
    });

    test("is as long as the clip when its file cannot be read", async () => {
        const edit = applyOp(MOVIE, { op: "music", file: join(FOLDER, "song.wav"), loop: false });
        expect(await playedOnceUs(VIDEO, edit)).toBeUndefined();
    });
});

describe("cut on the beat", () => {
    const beats = Array.from({ length: 40 }, (_, index) => ({ atSec: 0.2 + index * 0.5, bar: index % 4 === 0 }));
    const file = { beats, durationSec: 20 };
    const song = (startSec: number, hits: number[]) => ({
        name: "song.wav",
        startSec,
        beatSec: 0.5,
        lengthSec: 30,
        hits,
        beats: (start: number) =>
            playedBeats(file, { startSec: start, lengthSec: 30, loop: true }).map((beat) => ({
                ...beat,
                sourceSec: beat.outSec,
            })),
        toOutput: (sec: number) => sec,
    });

    test("a loop goes on from the beginning of the file", () => {
        const played = playedBeats(file, { startSec: 10, lengthSec: 30, loop: true });
        expect(played[0].outSec).toBeCloseTo(0.2);
        expect(played.some((beat) => Math.abs(beat.outSec - 10.2) < 0.001)).toBe(true);
        expect(playedBeats(file, { startSec: 10, lengthSec: 30, loop: false }).at(-1)?.outSec).toBeCloseTo(9.7);
    });

    test("the music moves by less than a beat until the cuts fall on beats", () => {
        const found = bestStart(song(0, [4, 9, 13.5]), [4, 9, 13.5]);
        expect(found).toMatchObject({ before: 0, after: 3 });
        expect(found.startSec).toBeCloseTo(0.2, 1);
    });

    test("zooms start and end on bars, and there is no proposal without beats", () => {
        const facts = factsWith(heads(0, 30, () => HEAD));
        const layout = [{ kind: "head", fromSec: 0, toSec: 30 } as const];
        const look = { ...contextWith().look, zooms: "many" as const };
        const [proposal] = beatCut.propose(facts, contextWith({ layout, look, music: song(0.2, []) }));
        const zooms = proposal.ops.flatMap((op) => (op.op === "zoom" ? [op] : []));
        expect(zooms).toHaveLength(6);
        expect(zooms.map((zoom) => [zoom.from, zoom.to]).slice(0, 2)).toEqual([
            [2, 4],
            [6, 8],
        ]);
        expect(proposal.reason).toContain("120 beats a minute");
        expect(accepted(proposal, withMusic).zooms).toHaveLength(6);
        // Six steps closer are a wild clip: without that wish only the music moves, and here it need not.
        expect(beatCut.propose(facts, contextWith({ layout, music: song(0.2, []) }))).toEqual([]);
        expect(beatCut.propose(facts, contextWith({ layout, look }))).toEqual([]);
        expect(beatCut.propose(facts, contextWith({ layout, music: editMusic(VIDEO, withMusic) }))).toEqual([]);
    });
});

describe("perfect loop", () => {
    /** Brightness runs up and down once in 20 s and then goes on somewhere else. */
    const frames = Array.from({ length: 200 }, (_, index) =>
        new Uint8Array(64).fill(index < 170 ? 100 + 80 * Math.sin((index / 160) * 2 * Math.PI) : 20)
    );

    test("finds the end whose picture is the first one again and cuts there", () => {
        const pairs = loopPairs(frames, 8);
        expect(pairs[0].difference).toBeLessThan(5);
        const facts = factsWith([...pairs, ...speech(3, "tak to je konec přátelé")], 25);
        const [proposal] = perfectLoop.propose(facts, contextWith({ kept: [{ fromSec: 0, toSec: 25 }] }));
        expect(proposal.atSec).toBeGreaterThan(19);
        expect(proposal.atSec).toBeLessThan(21.5);
        const movie = wholeProject({ video: VIDEO, durationUs: 25_000_000, ...SOURCE });
        const edit = accepted(proposal, movie);
        expect(edit.clips.at(-1)?.toUs).toBe(Math.round(proposal.atSec * 1e6));
        expect(leavesTrace(proposal.ops, edit)).toBe(true);
    });

    test("no end inside a word and none before the reaction", () => {
        const pair: Fact = { kind: "loop", fromSec: 0, toSec: 20, difference: 1, usual: 30, step: 2 };
        const kept = [{ fromSec: 0, toSec: 30 }];
        const count = (...facts: Fact[]) =>
            perfectLoop.propose(factsWith([pair, ...speech(3, "tak to je"), ...facts]), contextWith({ kept })).length;
        expect(count()).toBe(1);
        expect(count(...speech(19.5, "dlouhatánské", 1))).toBe(0);
        expect(count(loud(24))).toBe(0);
        expect(count({ ...pair, difference: 25 })).toBe(1);
        const jumpy = [{ ...pair, difference: 60, usual: 180, step: 70 }];
        expect(perfectLoop.propose(factsWith(jumpy), contextWith({ kept }))).toEqual([]);
    });

    test("a dark picture is close to every other dark one, and unknown words are no words to throw away", () => {
        const pair: Fact = { kind: "loop", fromSec: 0, toSec: 20, difference: 15, usual: 60, step: 2 };
        const light = (grey: string): Fact => ({
            kind: "light",
            atSec: 3,
            columns: 16,
            ...{ mean: grey.repeat(144), rough: "05".repeat(144) },
        });
        const said = speech(3, "tak to je konec");
        const comes = (...facts: Fact[]) => perfectLoop.propose(factsWith([pair, ...facts]), contextWith()).length;
        expect([comes(...said, light("80")), comes(...said, light("14")), comes(light("80"))]).toEqual([1, 0, 0]);
    });
});

describe("remix", () => {
    const said = [3, 6, 9].flatMap((at) => speech(at, "to není možné", 0.35));
    const facts = factsWith([...said, ...speech(12, "a tak dál")]);

    test("a sentence that is cut out is not the refrain, the one that plays is", () => {
        const other = [13, 16, 19].flatMap((at) => speech(at, "tak to je konec", 0.35));
        const words = [...said, ...other].flatMap((fact) => (fact.kind === "word" ? [fact] : []));
        const found = refrainOf(words, [{ fromSec: 0, toSec: 11 }]);
        expect(found).toMatchObject({ times: 3, fromSec: 9 });
        expect(found?.text).toContain("možné");
        expect(refrainOf(words, [{ fromSec: 0, toSec: 6 }])).toBeUndefined();
    });

    test("the sentence that comes back becomes a rhythm, only with a yes and heard times", () => {
        expect(refrainOf(said.flatMap((fact) => (fact.kind === "word" ? [fact] : [])))).toMatchObject({
            times: 3,
            fromSec: 9,
        });
        expect(remix.propose(facts, contextWith())).toEqual([]);
        const [proposal] = remix.propose(facts, contextWith({ permission: "Clip programme" }));
        expect(proposal.reason).toContain("Clip programme allows");
        const edit = accepted(proposal);
        const again = edit.clips.filter((clip) => clip.fromUs === 9_000_000 && clip.toUs === 10_050_000);
        expect(again).toHaveLength(3);
        // The drums last exactly as long as the four passes.
        expect((edit.audio.voiceovers?.[0].durationUs ?? 0) / 1e6).toBeCloseTo(4 * 1.05, 1);
    });
});

test("effects on the same seconds do not stand together", () => {
    const facts = factsWith([...speech(6, "já jsem nikdy nepil"), loud(7.6), laugh(7.6), music(2, 12)]);
    const [back] = rewind.propose(facts, contextWith());
    const muted: Proposal = {
        ...back,
        id: "bleep-1",
        effect: "bleep",
        size: "small",
        ops: [{ op: "audioMute", id: "movie-0", from: 6, to: 7 }],
    };
    expect(fights(back, muted)).toBe(false);
    expect(withinBudget([back, { ...back, id: "remix-1", effect: "remix" }])).toHaveLength(1);
});

describe("the music of an edit", () => {
    test("a zoom that plays twice is a hit both times", () => {
        const [clip] = withMusic.clips;
        const replayed: EditProject = {
            ...applyOp(withMusic, { op: "zoom", from: 2, to: 4 }, newFacts()),
            clips: [
                { ...clip, toUs: 10_000_000 },
                { ...clip, id: "again", fromUs: 0, toUs: 10_000_000 },
            ],
        };
        expect(editMusic(VIDEO, replayed)?.hits).toEqual([2, 10, 12]);
    });

    test("a failed beat sensor saves no list, so the next look tries again", async () => {
        const asked: string[] = [];
        const failing: typeof runNativeScan = async () => {
            asked.push("beat");
            return {
                facts: [],
                movie: { durationSec: 1, width: 0, height: 0 },
                stats: { seconds: 1 },
                failed: [{ sensor: "beat", error: "no beat model" }],
                cutout: { readings: [], masks: [], face: null },
            };
        };
        const scan = () => scanEditMusic(VIDEO, withMusic, { maxLoad: 50 }, failing);
        await expect(scan()).rejects.toThrow("no beat model");
        await expect(scan()).rejects.toThrow("no beat model");
        expect(asked).toHaveLength(2);
    });
});

describe("ends that keep to the words and to what is left", () => {
    test("a rewind turns round before the next word starts", () => {
        const word = (fromSec: number, toSec: number, text: string) =>
            ({ kind: "word", fromSec, toSec, text, estimated: false }) as const;
        const facts = factsWith([
            word(8, 8.5, "já"),
            word(8.5, 9, "jsem"),
            word(9, 9.94, "nepil."),
            word(10.3, 10.8, "fakt"),
            loud(9.5),
            laugh(9.5),
        ]);
        const made = rewind.byHand(9.5, { facts, context: contextWith() });

        expect("refused" in made ? {} : (made.values ?? {})).toMatchObject({ when: { toSec: 10.3 } });
    });

    test("a reaction that is cut away already stops no loop", () => {
        const frames = Array.from({ length: 200 }, (_, index) =>
            new Uint8Array(64).fill(index < 170 ? 100 + 80 * Math.sin((index / 160) * 2 * Math.PI) : 20)
        );
        const facts = factsWith([...loopPairs(frames, 8), ...speech(8, "tak to je konec"), loud(24), laugh(24)], 25);
        const [proposal] = perfectLoop.propose(facts, contextWith({ kept: [{ fromSec: 0, toSec: 22 }] }));

        expect(proposal).toBeDefined();
    });
});
