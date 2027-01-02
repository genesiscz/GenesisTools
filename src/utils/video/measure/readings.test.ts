import { describe, expect, test } from "bun:test";
import { eventsOf } from "@genesiscz/utils/stats/series";
import { againstUsual, baselineOf } from "./baseline";
import { basisOf } from "./basis";
import {
    type Channel,
    type ChannelName,
    type Clock,
    indexAt,
    noiseOf,
    realRate,
    type Subject,
    timeAt,
} from "./channel";
import { type Detector, detector, type SaidWord, type Turn } from "./detector";
import { type Gathered, gatherEvidence } from "./evidence";
import { gateOf, type MovieFacts } from "./gate";
import type { QuantityId } from "./quantity";
import { type Draft, errorOf, type Outcome, readingSchema } from "./reading";
import { readingsFileSchema, runDetectors } from "./run";
import { rowOf, sayTime, sayWhen } from "./say";
import { facesOfVoices } from "./who";

const STEP = 0.02;

/** A sound channel of `seconds` whose value comes from its time; NaN where the voice has a hole. */
function sound(name: ChannelName, seconds: number, valueAt: (sec: number) => number): Channel {
    const count = Math.round(seconds / STEP);
    const clock: Clock = { kind: "steps", fromSec: 0, stepSec: STEP, count, windowSec: 0.064 };
    return {
        name,
        of: "sound",
        clock,
        values: Float64Array.from({ length: count }, (_, i) => valueAt(timeAt(clock, i))),
        noise: 2,
    };
}

function picture(
    name: ChannelName,
    of: Subject,
    { seconds, fps, distinct = fps }: { seconds: number; fps: number; distinct?: number }
): Channel {
    const count = Math.round(seconds * fps);
    const seen = Array.from({ length: count }, (_, i) => Math.floor((i * distinct) / fps + 1e-9));
    return {
        name,
        of,
        clock: {
            kind: "frames",
            atSec: Float64Array.from({ length: count }, (_, i) => 3 + i / fps),
            isRepeat: Uint8Array.from(seen, (at, i) => (i > 0 && at === seen[i - 1] ? 1 : 0)),
            shots: [{ fromSec: 3, toSec: 3 + seconds }],
        },
        values: new Float64Array(count).fill(0.3),
        noise: 0.01,
    };
}

/** A voice that says a short thing each second, 120 Hz and a little around it, with one peak of 208 Hz at 28.6 s. */
const voice = sound("voice.pitch", 60, (sec) => {
    if (sec % 1 > 0.7) {
        return Number.NaN;
    }

    return sec >= 28.5 && sec < 28.7 ? 208 : 120 + 4 * Math.sin(sec * 9);
});

const alone: Turn[] = [{ speaker: "A", fromSec: 0, toSec: 60 }];

const peak = detector({
    id: "test-peak",
    version: 1,
    group: "voice",
    about: "speaker",
    science: "pitch",
    needs: { pitch: { read: "channel", name: "voice.pitch" } },
    params: { leastZ: 3.5, leastSec: 0.08 },
    say: (own) => `the voice stands ${own.leastZ} robust steps above its own middle for ${own.leastSec} s`,
    read({ pitch }, own, { of, usual }) {
        const all = usual(pitch);

        if ("tooLittle" in all) {
            return { found: [], windows: 0 };
        }

        const open = all.middle + own.leastZ * Math.max(all.spread, pitch.noise);
        const found = eventsOf(pitch.values, { open, keep: open, gap: 1, least: own.leastSec / STEP }).map(
            (event): Draft => {
                const when = {
                    fromSec: timeAt(pitch.clock, event.from),
                    toSec: timeAt(pitch.clock, event.to),
                    peakSec: timeAt(pitch.clock, event.peak),
                };
                return {
                    quantity: "pitch",
                    of,
                    when,
                    shape: { kind: "event" },
                    outcome: {
                        state: "measured",
                        value: event.top,
                        error: errorOf([{ from: "frame", size: pitch.noise }]),
                    },
                    against: againstUsual(event.top, usual(pitch, when), {
                        quantity: "pitch",
                        noise: pitch.noise,
                        windows: 60,
                    }),
                    basis: basisOf([pitch], when),
                    assumes: [],
                    say: "a pitch peak",
                };
            }
        );
        return { found, windows: 60 };
    },
});

const run = (gathered: Partial<Gathered>, list: Detector[] = [peak], subjects: Subject[] = ["speaker:A"]) =>
    runDetectors(list, gatherEvidence({ channels: [voice], turns: alone, ...gathered }), subjects);

describe("what does not compile", () => {
    test("a value without an error, a quantity that is not in the list, and a channel that was not declared", () => {
        // @ts-expect-error a measured value names its error, or says why nobody knows it
        const bare: Outcome = { state: "measured", value: 3 };
        // @ts-expect-error an error bar names at least one cause
        const empty: Outcome = { state: "measured", value: 3, error: { plus: 1, minus: 1, parts: [] } };
        // @ts-expect-error nobody can save a pulse
        const pulse: QuantityId = "pulse";
        const greedy = () =>
            detector({
                id: "greedy",
                version: 1,
                group: "voice",
                about: "speaker",
                science: "pitch",
                needs: { pitch: { read: "channel", name: "voice.pitch" } },
                params: {},
                say: () => "",
                // @ts-expect-error the level was not declared
                read: ({ level }) => ({ found: [], windows: level.values.length }),
            });
        expect([bare, empty, pulse, greedy]).toHaveLength(4);
    });

    test("and the saved file refuses them too", () => {
        const [reading] = run({}).readings;
        const saved = (change: object) => readingSchema.safeParse({ ...reading, ...change }).success;
        expect(saved({})).toBe(true);
        expect(saved({ outcome: { state: "measured", value: 3 } })).toBe(false);
        expect(saved({ outcome: { state: "measured", value: 3, error: { plus: 1, minus: 1, parts: [] } } })).toBe(
            false
        );
        expect(saved({ quantity: "pulse" })).toBe(false);
        expect(saved({ of: "liar" })).toBe(false);
    });
});

describe("the clock of the video", () => {
    test("gives each value the time that it has in the video, also when the first frame is late", () => {
        const lids = picture("face.lids", "face:1", { seconds: 2, fps: 30 });
        expect(timeAt(lids.clock, 0)).toBe(3);
        expect(indexAt(lids.clock, 3.5)).toBe(15);
        expect(indexAt(lids.clock, 99)).toBe(60);

        for (const index of [0, 7, 1429, 2999]) {
            expect(indexAt(voice.clock, timeAt(voice.clock, index))).toBe(index);
        }
    });

    test("counts distinct frames: 24 pictures in a file of 60 are 24", () => {
        expect(realRate(picture("face.lids", "face:1", { seconds: 10, fps: 60, distinct: 24 }).clock)).toBeCloseTo(
            24,
            0
        );
        expect(realRate(voice.clock)).toBeNull();
    });

    test("finds the jitter of a channel, and never less than its step", () => {
        expect(noiseOf([1, 1, 1, 1, 1], 0.5)).toBe(0.5);
        const shaky = Array.from({ length: 4000 }, (_, i) => 100 + 3 * Math.sin(i * i));
        expect(noiseOf(shaky, 0.1)).toBeGreaterThan(1.5);
    });
});

describe("what is usual for a person", () => {
    const spans = [{ fromSec: 0, toSec: 60 }];

    test("leaves the judged moment out", () => {
        const loud = sound("voice.pitch", 30, (sec) =>
            sec % 1 > 0.7 ? Number.NaN : sec >= 10 && sec < 24 ? 300 : 120
        );
        const all = baselineOf(loud, { spans: [{ fromSec: 0, toSec: 30 }] });
        const others = baselineOf(loud, {
            spans: [{ fromSec: 0, toSec: 30 }],
            without: { fromSec: 10, toSec: 24 },
            leastRuns: 10,
        });
        expect("middle" in all && all.middle).toBe(120);
        expect("middle" in others && [others.middle, others.spread]).toEqual([120, 0]);
    });

    test("counts stretches of speech and not values, and says when they are too few", () => {
        const usual = baselineOf(voice, { spans });
        expect("runs" in usual && usual.runs).toBe(60);
        expect(baselineOf(voice, { spans: [{ fromSec: 0, toSec: 11 }] })).toEqual({
            tooLittle: "11 separate stretches to compare with, 20 are needed",
        });
    });

    test("is taken from one camera only, and a head that is always seen counts more than once", () => {
        const tilt = picture("face.tilt", "face:1", { seconds: 50, fps: 10 });
        const clock = {
            ...tilt.clock,
            shots: [
                { fromSec: 3, toSec: 48 },
                { fromSec: 48, toSec: 53 },
            ],
        } as Clock;
        const evidence = gatherEvidence({ channels: [{ ...tilt, clock }] });
        const first = evidence.usual({ ...tilt, clock }, "face:1", { fromSec: 20, toSec: 21 });
        expect("runs" in first && first.runs).toBeGreaterThanOrEqual(20);
        expect(evidence.usual({ ...tilt, clock }, "face:1", { fromSec: 50, toSec: 51 })).toHaveProperty("tooLittle");
    });

    test("has no second in which both speak", () => {
        const turns: Turn[] = [...alone, { speaker: "B", fromSec: 30, toSec: 60 }];
        const own = gatherEvidence({ channels: [voice], turns }).channel("voice.pitch", "speaker:A");
        expect("values" in own && own.values.subarray(indexAt(voice.clock, 30)).every(Number.isNaN)).toBe(true);
        expect("values" in own && own.values[0]).toBe(120);
    });
});

describe("a run", () => {
    test("writes a value with its error, its rule and its distance from the usual", () => {
        const file = run({});
        expect(file.readings).toHaveLength(1);
        const [reading] = file.readings;
        expect(reading.id).toBe("test-peak/speaker:A/28.50");
        expect(reading.against?.percent).toBeCloseTo(73, 0);
        expect(file.baselines.map(({ id }) => id)).toEqual([reading.against?.baseline ?? ""]);
        expect(file.ran).toEqual([{ detector: "test-peak", of: "speaker:A", answer: "readings", windows: 60 }]);
        expect<unknown>(readingsFileSchema.parse(structuredClone(file))).toEqual(file);
        expect(rowOf(reading, file.baselines)).toMatchObject({
            at: "0:28.5",
            value: "208 Hz",
            error: "plus or minus 2, from the frame",
            against: "73% over the usual of this speaker (120 Hz)",
            chance: expect.stringMatching(/^of \d+ windows, chance alone puts .+ this far off$/),
            rule: "the voice stands 3.5 robust steps above its own middle for 0.08 s",
            basis: "10 values",
            quality: "good",
        });
    });

    test("keeps nothing found, not looked for, and inconclusive apart", () => {
        const flat = sound("voice.pitch", 60, (sec) => (sec % 1 > 0.7 ? Number.NaN : 120));
        expect(run({ channels: [flat] }).ran).toEqual([
            { detector: "test-peak", of: "speaker:A", answer: "nothing", windows: 60 },
        ]);
        expect(run({ channels: [] }).ran[0]).toMatchObject({ answer: "missing", because: "the pitch was not read" });
        expect(run({}, [peak], []).ran[0]).toMatchObject({ answer: "missing", because: "nobody said who speaks" });
    });

    test("gives a detector of a speaker the face that was joined to him, and no other one", () => {
        const mouth = picture("face.mouth", "face:2", { seconds: 50, fps: 25 });
        const looks = (gathered: Partial<Gathered>) =>
            gatherEvidence({ channels: [mouth], turns: alone, ...gathered }).channel("face.mouth", "speaker:A");
        expect(looks({})).toEqual({ missing: "the face of this voice was not seen" });
        expect(looks({ faceOf: { A: "face:2" } })).toBe(mouth);
    });

    test("stops a detector that makes a number out of nothing", () => {
        const broken: Detector = {
            ...peak,
            run: (evidence, of) => {
                const answer = peak.run(evidence, of);
                const found = "found" in answer ? answer.found : [];
                return {
                    windows: 1,
                    found: found.map((draft) => ({
                        ...draft,
                        outcome: { state: "measured", value: Number.NaN, error: { unknown: "x" } },
                    })),
                };
            },
        };
        expect(() => run({}, [broken])).toThrow();
    });
});

describe("whether a video is good enough", () => {
    const lids = {
        read: "channel",
        name: "face.lids",
        fps: { no: 20, weak: 50 },
        facePx: { no: 120, weak: 200 },
    } as const;
    const eyes = detector({
        id: "test-eyes",
        version: 1,
        group: "face",
        about: "face",
        science: "blink",
        needs: { lids },
        params: {},
        say: () => "the eye is closed",
        read: () => ({ found: [], windows: 1 }),
    });
    const facts: MovieFacts = {
        fps: 60,
        evenSteps: true,
        sound: true,
        faces: { found: 1, widthPx: 300 },
        speakers: 1,
        words: true,
        length: false,
    };

    test("is answered before a pass as it is answered in it", () => {
        const before = (fps: number, widthPx: number) => gateOf(eyes, { ...facts, fps, faces: { found: 1, widthPx } });
        const after = (fps: number, widthPx: number) => {
            const width = picture("face.width", "face:1", { seconds: 4, fps });
            const channels = [
                picture("face.lids", "face:1", { seconds: 4, fps }),
                { ...width, values: width.values.map(() => widthPx) },
            ];
            return runDetectors([eyes], gatherEvidence({ channels }), ["face:1"]).ran[0];
        };
        expect(before(60, 300).answer).toBe("yes");
        expect(before(24, 300)).toEqual({ answer: "weak", because: "24 distinct frames a second, 50 are needed" });

        for (const [fps, widthPx] of [
            [15, 300],
            [60, 80],
        ] as const) {
            expect(before(fps, widthPx).answer).toBe("no");
            expect(after(fps, widthPx)).toMatchObject({ answer: "missing", because: before(fps, widthPx).because });
        }

        expect(after(24, 300).answer).toBe("nothing");
    });

    test("says that nobody looked for a face, and asks how many people speak", () => {
        expect(gateOf(eyes, { ...facts, faces: { notLooked: "the Mac does other work" } })).toEqual({
            answer: "weak",
            because: "faces were not looked for: the Mac does other work",
        });
        expect(gateOf(eyes, { ...facts, faces: { found: 0, widthPx: null } }).answer).toBe("no");
        expect(gateOf(peak, { ...facts, speakers: null }).because).toBe("nobody said how many people speak");
        expect(gateOf(peak, { ...facts, sound: false }).because).toBe("the video has no sound");
    });

    test("a word with a guessed time is no heard word", () => {
        const word = (estimated: boolean): SaidWord => ({ text: "no", fromSec: 1, toSec: 2, estimated, speaker: "A" });
        const heard = detector({
            id: "test-words",
            version: 1,
            group: "words",
            about: "speaker",
            science: "pitch",
            needs: { words: { read: "words", heard: true } },
            params: {},
            say: () => "x",
            read: ({ words }) => ({ found: [], windows: words.length }),
        });
        expect(run({ words: [word(true), word(false)] }, [heard]).ran[0].windows).toBe(1);
        expect(run({ words: [word(true)] }, [heard]).ran[0].answer).toBe("missing");
        expect(run({}, [heard]).ran[0].because).toBe("there is no transcript");
    });
});

test("errors add as squares, and the largest cause is named first", () => {
    const error = errorOf([
        { from: "fit", size: 3 },
        { from: "scale", size: 4 },
    ]);
    expect(error).toEqual({
        plus: 5,
        minus: 5,
        parts: [
            { from: "scale", share: 0.64 },
            { from: "fit", share: 0.36 },
        ],
    });
});

test("a time is written as minutes and seconds", () => {
    expect([sayTime(5.5), sayTime(125.04), sayTime(59.96)]).toEqual(["0:05.5", "2:05.0", "1:00.0"]);
    // The middle of two minutes is no place where something happened.
    expect(sayWhen({ fromSec: 0.5, toSec: 115.8, peakSec: 58.2 })).toBe("0:00.5 to 1:55.8");
    expect(sayWhen({ fromSec: 27, toSec: 28.5, peakSec: 27.4 })).toBe("0:27.4");
});

describe("whose face a voice has", () => {
    /** Syllables of uneven length, so that 1.5 s later the sound is another one. */
    const talks = (sec: number) => Math.sin(sec * 7) + Math.sin(sec * 11.3) > 0;
    const level = sound("sound.level", 40, (sec) => (talks(sec) ? -20 : -50));
    const mouth = (of: Subject, openAt: (sec: number) => number): Channel => {
        const made = picture("face.mouth", of, { seconds: 37, fps: 25 });
        return { ...made, values: made.values.map((_, i) => openAt(timeAt(made.clock, i))) };
    };
    const turns: Turn[] = [
        { speaker: "A", fromSec: 3, toSec: 20 },
        { speaker: "B", fromSec: 21, toSec: 38 },
    ];

    test("takes the mouth that moves with the sound, and none for a voice whose face is not seen", () => {
        const first = mouth("face:1", (sec) => (sec < 20 && talks(sec) ? 0.5 : 0.1));
        const chews = mouth("face:2", (sec) => 0.3 + 0.2 * Math.sin(sec * 5));
        expect(facesOfVoices([chews, first], level, turns).map(({ speaker, face }) => [speaker, face])).toEqual([
            ["A", "face:1"],
            ["B", null],
        ]);
    });

    test("names nobody when two mouths move alike", () => {
        const twins = ["face:1", "face:2"].map((of) => mouth(of as Subject, (sec) => (talks(sec) ? 0.5 : 0.1)));
        expect(facesOfVoices(twins, level, turns)[0].face).toBeNull();
    });
});
