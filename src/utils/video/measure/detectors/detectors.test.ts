import { describe, expect, test } from "bun:test";
import { type Channel, type Clock, timeAt } from "../channel";
import type { SaidWord, Turn } from "../detector";
import { type Gathered, gatherEvidence } from "../evidence";
import { runDetectors } from "../run";
import { rowOf } from "../say";
import { DETECTORS } from "./index";

const STEP = 0.02;
type Range = readonly [from: number, to: number];

/** A level of -25 dBFS where somebody sounds and -60 elsewhere, each value the mean power of its window as the app reads it. */
function level(seconds: number, loud: readonly Range[], { floor = -60 } = {}): Channel {
    const count = Math.round(seconds / STEP);
    const windowSec = 0.064;
    const clock: Clock = { kind: "steps", fromSec: 0, stepSec: STEP, count, windowSec };
    const power = (db: number) => 10 ** (db / 10);
    return {
        name: "sound.level",
        of: "sound",
        clock,
        values: Float64Array.from({ length: count }, (_, i) => {
            const start = timeAt(clock, i) - windowSec / 2;
            const loudSec = loud.reduce(
                (sum, [from, to]) => sum + Math.max(0, Math.min(to, start + windowSec) - Math.max(from, start)),
                0
            );
            return 10 * Math.log10((loudSec * power(-25) + (windowSec - loudSec) * power(floor)) / windowSec);
        }),
        noise: 1,
    };
}

const word = (text: string, fromSec: number, toSec: number, speaker: string | null = "A"): SaidWord => ({
    text,
    fromSec,
    toSec,
    speaker,
    estimated: false,
});

const turn = (speaker: string, fromSec: number, toSec: number): Turn => ({ speaker, fromSec, toSec });

function run(id: string, gathered: Partial<Gathered>, speaker = "A") {
    return runDetectors(
        DETECTORS.filter((entry) => entry.id === id),
        gatherEvidence({ channels: [], ...gathered }),
        [`speaker:${speaker}`]
    );
}

/** Of a file, only the readings that are further off than chance explains. */
const standing = (file: ReturnType<typeof run>) => ({
    ...file,
    readings: file.readings.filter((reading) => rowOf(reading, file.baselines).standsOut),
});

const values = (file: ReturnType<typeof run>) =>
    file.readings.map(({ outcome }) =>
        outcome.state === "measured" ? Number(outcome.value.toFixed(2)) : outcome.state
    );

describe("pause", () => {
    const words = [
        word("one", 0, 1),
        word("two", 1.6, 3),
        word("three", 3.1, 4),
        word("yes", 5, 6, "B"),
        word("four", 7, 8),
    ];
    const turns = [turn("A", 0, 4), turn("B", 5, 6), turn("A", 7, 8)];
    const loud: Range[] = [
        [0, 1],
        [1.6, 3],
        [3.1, 4],
        [5, 6],
        [7, 8],
    ];

    test("is a silence between two words of one speaker, measured in the level, with the error of its edges", () => {
        const file = run("pause", { channels: [level(9, loud, { floor: -80 })], words, turns });
        expect(values(file)).toEqual([0.6]);
        expect(file.readings[0].quote).toBe("one ... two");
        expect(file.readings[0].outcome).toMatchObject({
            error: { plus: expect.closeTo(0.04, 2), minus: expect.closeTo(0.03, 2) },
        });
        expect(file.readings[0].against).toBeNull();
    });

    test("is as long as it was, also when the start of a voice fills only a small part of a window", () => {
        for (const late of [0, 0.004, 0.009, 0.013, 0.018]) {
            const file = run("pause", {
                channels: [
                    level(4, [
                        [0, 1 + late],
                        [1.6, 3],
                    ]),
                ],
                words: [word("one", 0, 1), word("two", 1.6, 3)],
                turns: [turn("A", 0, 3)],
            });
            const [{ outcome }] = file.readings;
            expect(outcome.state === "measured" && Math.abs(outcome.value - (0.6 - late))).toBeLessThan(0.012);
        }
    });

    test("is compared with the other pauses once there are 20 of them", () => {
        const starts = Array.from({ length: 23 }, (_, i) => i * 2);
        const long = starts.map((at, i) => word("go", at, i === 10 ? at + 0.4 : at + 1.5));
        const file = run("pause", {
            channels: [
                level(
                    47,
                    long.map((entry) => [entry.fromSec, entry.toSec] as const)
                ),
            ],
            words: long,
            turns: [turn("A", 0, 47)],
        });
        expect(file.readings).toHaveLength(22);
        expect(file.readings[10].against).toMatchObject({ windows: 22 });
        expect(file.readings[10].against?.percent).toBeCloseTo(220, -1);
        expect(file.baselines.map(({ id }) => id)).toContain(file.readings[10].against?.baseline ?? "");
    });

    /** Thirty words of a second, each followed by a silence of a second, in which the sound falls like this. */
    const falling = (fall: (sinceSec: number) => number) => {
        const said = Array.from({ length: 30 }, (_, i) => word("go", 2 * i, 2 * i + 1));
        const dry = level(
            60,
            said.map((one) => [one.fromSec, one.toSec] as const)
        );
        const values = dry.values.map((db, i) => {
            const sinceSec = (timeAt(dry.clock, i) % 2) - 1;
            return sinceSec < 0 ? db : Math.max(db, -25 - fall(sinceSec));
        });
        return run("pause", { channels: [{ ...dry, values }], words: said, turns: [turn("A", 0, 60)] });
    };
    const inRoom = (dbPerSec: number) => falling((sinceSec) => 4 + dbPerSec * sinceSec);

    test("takes out the echo of a room, and says that it is less sure there", () => {
        for (const echoSec of [0.3, 0.5, 0.8]) {
            const { readings } = inRoom(60 / echoSec);
            expect(readings).toHaveLength(29);
            const [{ outcome }] = readings;
            expect(outcome.state === "measured" && Math.abs(outcome.value - 1)).toBeLessThan(0.05);
            expect(outcome).toMatchObject({
                error: {
                    plus: expect.closeTo(echoSec / 6, 1),
                    parts: expect.arrayContaining([expect.objectContaining({ from: "the echo of the room" })]),
                },
            });
        }
    });

    test("does not take the soft end of a word for an echo", () => {
        const [{ outcome }] = falling((sinceSec) =>
            sinceSec < 0.06 ? 400 * sinceSec : 24 + 40 * (sinceSec - 0.06)
        ).readings;
        expect(outcome.state === "measured" && Math.abs(outcome.value - 1)).toBeLessThan(0.1);
        const parts = "error" in outcome && "parts" in outcome.error ? outcome.error.parts : [];
        expect(parts.map(({ from }) => from)).not.toContain("the echo of the room");
    });

    test("can be shorter in noise, which covers the soft ends of words, and then a short one is not told", () => {
        const errorWith = (floor: number) => {
            const [{ outcome }] = run("pause", { channels: [level(9, loud, { floor })], words, turns }).readings;
            return outcome.state === "measured" && "plus" in outcome.error ? outcome.error : { plus: 0, minus: 0 };
        };
        expect(errorWith(-80).minus).toBeCloseTo(0.03, 2);
        expect(errorWith(-55).minus).toBeGreaterThan(0.15);
        expect(errorWith(-45).minus).toBeGreaterThan(0.25);
        expect(errorWith(-45).plus).toBeLessThan(0.05);

        const short = {
            words: [word("one", 0, 1), word("two", 1.3, 3)],
            turns: [turn("A", 0, 3)],
        };
        const said = [
            [0, 1],
            [1.3, 3],
        ] as const;
        expect(values(run("pause", { channels: [level(4, said, { floor: -80 })], ...short }))).toEqual([0.3]);
        expect(values(run("pause", { channels: [level(4, said, { floor: -43 })], ...short }))).toEqual([
            "inconclusive",
        ]);
    });

    test("says that a hall echoes too long", () => {
        expect(inRoom(60 / 1.8).ran[0]).toMatchObject({
            answer: "missing",
            because: expect.stringMatching(/^the room echoes for 1\.\d s/),
        });
    });

    test("goes through a quiet sound that is no word, and stops at a loud one", () => {
        const between = (db: number) => {
            const channel = level(4, [
                [0, 1],
                [3, 4],
            ]);
            return values(
                run("pause", {
                    channels: [
                        {
                            ...channel,
                            values: channel.values.map((value, i) => {
                                const at = timeAt(channel.clock, i);
                                return at > 1.8 && at < 2.2 ? db : value;
                            }),
                        },
                    ],
                    words: [word("one", 0, 1), word("two", 3, 4)],
                    turns: [turn("A", 0, 1), turn("A", 3, 4)],
                })
            );
        };
        expect(between(-40)).toEqual([2]);
        // As loud as the speaker, so it may be an "uh": two silences with sharp edges.
        expect(between(-24)).toEqual([expect.closeTo(0.8, 1), expect.closeTo(0.8, 1)]);
        // A little quieter, so it can be somebody else, and nobody knows where the silence ends.
        expect(between(-27)).toEqual(["inconclusive", "inconclusive"]);
    });

    test("says that the room is too loud, and invents nothing", () => {
        const file = run("pause", { channels: [level(9, loud, { floor: -32 })], words, turns });
        expect(file.readings).toEqual([]);
        expect(file.ran[0]).toMatchObject({ answer: "missing" });
        expect(file.ran[0].because).toStartWith("the room is too loud");
    });
});

describe("gap", () => {
    test("is the silence before an answer, and below zero when both talk", () => {
        const turns = [turn("A", 0, 3), turn("B", 4, 6), turn("A", 5.2, 9)];
        const file = run(
            "gap",
            {
                channels: [
                    level(10, [
                        [0, 3],
                        [3.8, 9],
                    ]),
                ],
                turns,
            },
            "B"
        );
        expect(values(file)).toEqual([0.8]);
        const again = run("gap", { channels: [level(10, [[0, 9]])], turns });
        expect(values(again)).toEqual([-0.8]);
        expect(again.readings[0].outcome).toMatchObject({ error: { unknown: expect.any(String) } });
    });

    test("needs two voices", () => {
        const file = run("gap", { channels: [level(4, [[0, 3]])], turns: [turn("A", 0, 3)] });
        expect(file.ran[0].because).toBe("1 of 2 voices were found");
    });
});

describe("repeats", () => {
    const said = (texts: string[], speaker: string | null = "A") =>
        texts.map((text, i) => word(text, i, i + 0.5, speaker));

    test("counts a word and a phrase that are said again, whatever their case and punctuation", () => {
        const file = run("repeats", {
            words: said(["Nie,", "nie", "NIE.", "že", "to", "Že", "to!", "no", "ne", "no"]),
        });
        expect(values(file)).toEqual([3, 2]);
        expect(file.readings.map(({ quote }) => quote)).toEqual(["Nie, nie NIE.", "že to Že to!"]);
    });

    test("keeps apart letters with marks, a long wait, and words of nobody", () => {
        expect(values(run("repeats", { words: said(["byt", "být"]) }))).toEqual([]);
        expect(values(run("repeats", { words: [word("jo", 0, 1), word("jo", 9, 10)] }))).toEqual([]);
        expect(values(run("repeats", { words: said(["jo", "jo"], null) }))).toEqual([]);
    });
});

describe("pace", () => {
    test("leaves the pauses out, and names a run that is far from the others", () => {
        let at = 0;
        const words = Array.from({ length: 690 }, (_, i) => {
            const length = i >= 300 && i < 330 ? 0.6 : 0.3;
            const entry = word("w", at, at + length);
            at += length + (i % 5 === 4 ? 1 : 0);
            return entry;
        });
        const file = run("pace", { words });
        expect(values(file)).toEqual([expect.closeTo(191.67, 1), 100]);
        expect(file.readings[1]).toMatchObject({ say: "speaks slower here", against: { windows: 23 } });
        expect(run("pace", { words: words.slice(0, 29) }).ran[0]).toMatchObject({ answer: "missing" });
    });
});

describe("a time over a cut", () => {
    const words = [word("one", 0, 1), word("two", 2, 3)];
    const gathered = {
        channels: [
            level(4, [
                [0, 1],
                [2, 3],
            ]),
        ],
        words,
        turns: [turn("A", 0, 3)],
    };

    test("is the work of an editor and has no value", () => {
        expect(values(run("pause", { ...gathered, cuts: [1.5] }))).toEqual(["inconclusive"]);
        expect(values(run("pause", { ...gathered, cuts: [0.5, 2.5] }))).toEqual([1]);
    });

    test("is measured when nobody looked, and says so", () => {
        const [reading] = run("pause", gathered).readings;
        expect(reading.assumes).toEqual(["no cut of the picture lies inside; nobody looked"]);
        expect(run("pause", { ...gathered, cuts: [] }).readings[0].assumes).toEqual([]);
    });
});

/** A voice around 120 Hz that speaks 0.7 s of each second, changed in one place. */
function voice(change: (sec: number) => number | null): Channel {
    const count = Math.round(60 / STEP);
    const clock: Clock = { kind: "steps", fromSec: 0, stepSec: STEP, count, windowSec: 0.064 };
    const natural = (sec: number) => 120 + 3 * Math.sin(sec * 9) + 4 * Math.sin(Math.floor(sec) * 2.3);
    return {
        name: "voice.pitch",
        of: "sound",
        clock,
        values: Float64Array.from({ length: count }, (_, i) => {
            const sec = timeAt(clock, i);
            return sec % 1 > 0.7 ? Number.NaN : (change(sec) ?? natural(sec));
        }),
        noise: 1,
    };
}

/** A phrase from 28 to 28.7 s that glides up to a pitch and back, as a voice does. */
const glide =
    (hz: number) =>
    (sec: number): number | null =>
        sec >= 28 && sec <= 28.7 ? 120 + (hz - 120) * Math.sin((Math.PI * (sec - 28)) / 0.7) : null;

describe("pitch", () => {
    const turns = [turn("A", 0, 60)];

    test("is the middle of the speech with its error", () => {
        const [reading] = run("pitch", { channels: [voice(() => null)], turns }).readings;
        expect(reading.outcome).toMatchObject({ state: "measured", value: expect.closeTo(120, -1) });
        // The soft ends of sentences are not read, so the value can only be too high.
        const { error } = reading.outcome.state === "measured" ? reading.outcome : { error: { unknown: "" } };
        expect("plus" in error && error.minus - error.plus).toBeGreaterThan(2);
        expect(reading.shape).toEqual({ kind: "curve", channel: "voice.pitch" });
    });

    test("names the one stretch that goes far over the tops of the others", () => {
        const file = run("pitch-peak", { channels: [voice(glide(210))], turns });
        expect(values(file)).toEqual([expect.closeTo(208, -1)]);
        expect(file.readings[0].when.peakSec).toBeCloseTo(28.35, 1);
        expect(file.readings[0].outcome).toMatchObject({
            error: { plus: expect.closeTo(8, 0), minus: expect.closeTo(8, 0) },
        });
        expect(file.readings[0].say).toMatch(
            /^7\d% \(9\.\d semitones\) over the middle of all speech of this speaker, 1\d\d Hz$/
        );
        expect(file.ran[0].windows).toBe(60);
    });

    test("names the farthest stretch also when it is an ordinary one, and its row says so", () => {
        const file = run("pitch-peak", { channels: [voice(() => null)], turns });
        expect(file.readings).toHaveLength(1);
        expect(rowOf(file.readings[0], file.baselines)).toMatchObject({
            title: "Pitch peaks and range",
            standsOut: false,
            chance: expect.stringMatching(/^of 60 windows, chance alone puts about/),
        });
    });

    test("is not led by the finder that jumps to twice the pitch", () => {
        const jumps = voice((sec) => (sec >= 28.2 && sec < 28.34 ? 241 : null));
        expect(values(standing(run("pitch-peak", { channels: [jumps], turns })))).toEqual([]);
    });

    test("is not led by a part that jumps off faster than a voice can move", () => {
        const jump = voice((sec) => (sec >= 28.2 && sec < 28.5 ? 190 : null));
        expect(values(standing(run("pitch-peak", { channels: [jump], turns })))).toEqual([]);
    });

    test("does not take a short tone far over the voice for its peak, and takes a shout", () => {
        const alone = (sec: number) =>
            voice((at) => (at >= 28.3 && at < 28.3 + sec ? 290 : at >= 28.2 && at < 28.4 + sec ? Number.NaN : null));
        expect(values(standing(run("pitch-peak", { channels: [alone(0.12)], turns })))).toEqual([]);
        expect(values(standing(run("pitch-peak", { channels: [alone(0.3)], turns })))).toEqual([290]);
    });

    test("does not take one lone value beside a hole for a peak", () => {
        const lone = voice((sec) =>
            sec >= 28.6 && sec < 28.66 ? Number.NaN : sec >= 28.66 && sec < 28.68 ? 290 : null
        );
        expect(values(standing(run("pitch-peak", { channels: [lone], turns })))).toEqual([]);
    });

    test("does not take a hiss far over the voice for its peak", () => {
        const hiss = voice((sec) => (sec >= 28.2 && sec < 28.5 ? 720 : null));
        expect(values(standing(run("pitch-peak", { channels: [hiss], turns })))).toEqual([]);
    });

    test("compares nothing when there is too little speech", () => {
        const file = run("pitch-peak", { channels: [voice(() => null)], turns: [turn("A", 0, 9)] });
        expect(file.ran[0]).toMatchObject({ answer: "missing", because: "9 moments to compare, 21 are needed" });
    });
});

describe("laughter", () => {
    /** The classifier's windows of 1.5 s, each 0.75 s after the one before. */
    const scores = (at: (sec: number) => number): Channel => {
        const clock: Clock = { kind: "steps", fromSec: 0.75, stepSec: 0.75, count: 79, windowSec: 1.5 };
        return {
            name: "sound.laugh",
            of: "sound",
            clock,
            values: Float64Array.from({ length: clock.count }, (_, i) => at(timeAt(clock, i))),
            noise: 0.01,
        };
    };
    const laughs = scores((sec) => (sec > 28 && sec < 30 ? (sec < 29 ? 0.7 : 0.9) : 0.05));

    test("is one event for windows that overlap, with the highest score and whose it is left open", () => {
        const file = runDetectors(
            DETECTORS.filter(({ id }) => id === "laugh"),
            gatherEvidence({ channels: [laughs] }),
            ["sound"]
        );
        expect(values(file)).toEqual([0.9]);
        expect(file.readings[0]).toMatchObject({
            when: { fromSec: 27.75, toSec: 30, peakSec: 29.25 },
            say: expect.stringMatching(/does not say whose/),
        });
        expect(rowOf(file.readings[0], file.baselines).standsOut).toBe(false);
    });

    test("is no speech, so its high pitch is not the peak of a voice", () => {
        const high = voice(glide(230));
        const turns = [turn("A", 0, 60)];
        expect(values(standing(run("pitch-peak", { channels: [high], turns })))).toEqual([expect.closeTo(228, -1)]);
        expect(values(standing(run("pitch-peak", { channels: [high, laughs], turns })))).toEqual([]);
    });
});

describe("tilt", () => {
    /** A head at 25 frames a second that sways by 2 degrees. */
    function head(change: (sec: number) => number | null, cut = 60): Channel {
        const count = 60 * 25;
        const atSec = Float64Array.from({ length: count }, (_, i) => i / 25);
        return {
            name: "face.tilt",
            of: "face:1",
            clock: {
                kind: "frames",
                atSec,
                isRepeat: new Uint8Array(count),
                shots: [{ fromSec: 0, toSec: cut }, ...(cut < 60 ? [{ fromSec: cut, toSec: 60 }] : [])],
            },
            values: atSec.map((sec) => change(sec) ?? 2 * Math.sin(sec * 0.9)),
            noise: 0.3,
        };
    }

    const wide: Channel = { ...head(() => 300), name: "face.width" };
    const tilts = (channel: Channel) =>
        runDetectors(
            DETECTORS.filter(({ id }) => id === "tilt"),
            gatherEvidence({ channels: [channel, wide] }),
            ["face:1"]
        );

    test("names a head that leans for a second once, with the side", () => {
        const file = tilts(head((sec) => (sec >= 36 && sec < 37 ? 24.7 : null)));
        expect(values(file)).toEqual([24.7]);
        expect(file.readings[0]).toMatchObject({
            when: { fromSec: 36, toSec: 37 },
            say: expect.stringMatching(/right/),
        });
    });

    test("has an error that many pictures do not make smaller: the eyes stand wrong in all of them", () => {
        const { readings, baselines } = tilts(head((sec) => (sec >= 36 && sec < 37 ? 24.7 : null)));
        const [{ outcome }] = readings;
        expect(rowOf(readings[0], baselines).error).toMatch(/, mostly from where the eyes are placed$/);
        expect(outcome).toMatchObject({
            state: "measured",
            error: { parts: [{ from: "where the eyes are placed" }, {}] },
        });
        expect(outcome.state === "measured" && "plus" in outcome.error ? outcome.error.plus : 0).toBeGreaterThan(0.85);
    });

    test("does not read a face that jumps from frame to frame: the finder took a picture of an eye for one", () => {
        const jumps = head((sec) => (sec >= 36 && sec < 37 ? (Math.round(sec * 25) % 2 ? 57 : 4) : null));
        expect(values(standing(tilts(jumps)))).toEqual([]);
    });

    test("does not compare over a cut: another camera stands at another angle", () => {
        expect(values(standing(tilts(head((sec) => (sec >= 40 ? 15 : null), 40))))).toEqual([]);
    });
});
