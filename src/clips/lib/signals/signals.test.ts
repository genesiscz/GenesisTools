import { describe, expect, test } from "bun:test";
import { isWritten } from "../screen-words";
import { AlertSignal } from "./alert";
import { ChatSpikeSignal } from "./chat-spike";
import { clipAsks } from "./clip-words";
import { CutsceneSignal } from "./cutscene";
import { faceEvidence } from "./face-evidence";
import { faceSpans } from "./face-spans";
import { amountOf, BigWinSignal, GamblingSignal } from "./gambling";
import { GameWordSignal } from "./game-word";
import { HandFaceSignal } from "./hand-face";
import { SIGNALS } from "./index";
import { MeetingSignal } from "./meeting";
import { MouthShockSignal } from "./mouth-shock";
import { PictureChangeSignal } from "./picture-change";
import { type FrameNumbers, findHomes, PictureTrack } from "./picture-track";
import { measureSignals } from "./registry";
import { ShoulderShakeSignal } from "./shoulder-shake";
import { StillPictureSignal } from "./still-picture";
import { SubGiftSignal } from "./sub-gift";
import { Tracks } from "./tracks";
import type { ClipSignal, SignalInput, SignalSpan } from "./types";
import { whoseVoice } from "./whose-voice";

const LENGTH_SEC = 1200;

/** Twenty minutes of calm talk; `changes` puts something else into some seconds. */
function talk(changes: Record<string, Array<[fromSec: number, toSec: number, value: number]>>): Tracks {
    // Small swings, because a usual without any spread says nothing about what is unusual.
    const swing = (i: number, size: number) => size * Math.sin(i * 1.7);
    const calm: Record<string, (i: number) => number> = {
        db: (i) => -24 + swing(i, 3),
        peakDb: (i) => -20 + swing(i, 3),
        pitch: (i) => 120 + swing(i, 12),
        voiced: () => 0.8,
        bright: (i) => 400 + swing(i, 60),
        syllables: (i) => 2 + swing(i, 1),
        speech: () => 0.95,
        laughter: () => 0.01,
        shouting: () => 0.01,
        scream: () => 0,
        music: () => 0.05,
        singing: () => 0.01,
        again: () => 0.1,
    };
    const tracks = Object.entries(calm).map(([name, usual]) => ({
        name,
        // The classifier's value of a window stands half a second later (tracks.ts).
        fromSec: ["speech", "laughter", "shouting", "scream", "music", "singing"].includes(name) ? -0.5 : 0,
        stepSec: 0.5,
        values: Array.from({ length: LENGTH_SEC * 2 }, (_, i) => {
            const change = changes[name]?.find(([from, to]) => i / 2 >= from && i / 2 < to);
            return change ? change[2] : usual(i);
        }),
    }));
    return new Tracks(LENGTH_SEC, [{ fromSec: 0, toSec: LENGTH_SEC, tracks }]);
}

const input = (tracks: Tracks): Omit<SignalInput, "of"> => ({
    durationSec: LENGTH_SEC,
    tracks,
    picture: null,
    words: null,
    chat: null,
    viewers: null,
});

const measure = (tracks: Tracks) =>
    Object.fromEntries(measureSignals(SIGNALS, input(tracks)).map(({ signal, spans }) => [signal.id, spans]));

describe("the signals of a voice", () => {
    test("calm talk is no moment", () => {
        const found = Object.entries(measure(talk({}))).filter(([, spans]) => spans.some((span) => span.score >= 0.3));
        expect(found).toEqual([]);
    });

    test("one laugh with a breath in it is one laugh, and nobody claims to have seen it", () => {
        const { laugh } = measure(
            talk({
                laughter: [
                    [300, 302, 0.9],
                    [302.5, 305, 0.8],
                ],
            })
        );
        expect(laugh).toMatchObject([{ fromSec: 300, toSec: 305, say: "somebody laughs for 5 s" }]);
        expect(laugh[0].sure).toBeLessThan(0.6);
    });

    test("a shout that is louder than his usual says by how much, and the same word said calmly is weaker", () => {
        const loud = measure(talk({ shouting: [[600, 602, 0.8]], db: [[600, 602, -10]], peakDb: [[600, 602, -6]] }));
        const calm = measure(talk({ shouting: [[600, 602, 0.8]] }));
        expect(loud.shout[0].say).toBe("somebody shouts, 14 dB over his usual");
        expect(loud.shout[0].score).toBeGreaterThan(calm.shout[0].score);
    });

    test("silence counts only when something loud was there before", () => {
        const silent = { speech: [[602, 608, 0]], db: [[602, 608, -60]] } satisfies Parameters<typeof talk>[0];
        expect(measure(talk(silent))["quiet-after-loud"]).toEqual([]);
        const after = measure(talk({ ...silent, scream: [[600, 602, 0.95]] }))["quiet-after-loud"];
        expect(after).toMatchObject([{ fromSec: 602, toSec: 608 }]);
    });
});

describe("a held tone", () => {
    const tone = (music: number, db: number) =>
        measure(talk({ singing: [[600, 604, 0.9]], music: [[600, 604, music]], db: [[600, 604, db]] })).sing;

    test("is a moment when it is loud and no band plays with it", () => {
        expect(tone(0.02, -14)[0].say).toBe("somebody holds a tone for 4 s");
        expect(tone(0.8, -14)).toEqual([]);
        expect(tone(0.02, -24)).toEqual([]);
    });
});

describe("a laugh after a silence", () => {
    const laughs: Record<string, Array<[number, number, number]>> = {
        laughter: [[600, 604, 0.9]],
        db: [[600, 604, -16]],
    };

    test("names how long nobody spoke, and a laugh in the middle of a talk is none", () => {
        const quiet = measure(talk({ ...laughs, speech: [[588, 600, 0]] }))["laugh-after-silence"];
        expect(quiet).toHaveLength(1);
        expect(quiet[0].say).toBe("nobody says a word for 12 s, and then he laughs");
        expect(measure(talk(laughs))["laugh-after-silence"]).toEqual([]);
        // The last silent sample counts: exactly the least length of a silence is one.
        const short = measure(talk({ ...laughs, speech: [[596, 600, 0]] }))["laugh-after-silence"];
        expect(short.map((row) => row.say)).toEqual(["nobody says a word for 4 s, and then he laughs"]);
    });
});

describe("the signals of his face and his body", () => {
    const FACE = { x: 0.8, y: 0.2, width: 0.06, height: 0.1 };

    /** Ten minutes of key frames, and ten seconds from 300 s on that somebody looked at closely. */
    function seen(change: (sec: number) => Partial<FrameNumbers> & { size?: number; smile?: number }): PictureTrack {
        const frame = (atSec: number, sec: number | null): FrameNumbers => {
            const { size = 1, smile = 0, ...own } = sec === null ? {} : change(sec);
            const wobble = 0.01 * Math.sin(atSec * 1.3);
            const box = { ...FACE, height: FACE.height * size, width: FACE.width * size };
            const face = {
                box,
                sure: 0.9,
                mouthGap: 0.05 + wobble,
                mouthWide: 0.4 + wobble + smile,
                corners: wobble + smile,
            };
            return { atSec, faces: [face], handOnFace: 0, stir: 0.1, bob: 0, ...own };
        };
        // The key frame in the middle of the close look would show him where the look does not.
        const sparse = Array.from({ length: 60 }, (_, i) => frame(i * 10 + 5, null)).filter(
            ({ atSec }) => atSec !== 305
        );
        const close = Array.from({ length: 50 }, (_, i) => frame(300 + i * 0.2, i * 0.2));
        return new PictureTrack({ frames: [...sparse, ...close].sort((a, b) => a.atSec - b.atSec), sparse });
    }

    const look = (picture: PictureTrack, tracks: Tracks | null = null) =>
        Object.fromEntries(
            measureSignals(SIGNALS, { durationSec: 600, tracks, picture, words: null, chat: null, viewers: null }).map(
                ({ signal, spans }) => [signal.id, spans]
            )
        );

    test("a smile is one, and a hand that pulls the corner of the mouth up is none", () => {
        const smiles = (sec: number) => (sec > 3 && sec < 6 ? { smile: 0.3 } : {});
        expect(look(seen(smiles)).smile[0]).toMatchObject({ say: "he smiles for 2.6 s" });
        expect(look(seen((sec) => ({ ...smiles(sec), handOnFace: 0.6 }))).smile).toEqual([]);
    });

    test("while he watches something, a scream is his only when his face says so", () => {
        const screams = talk({ scream: [[303, 305, 0.9]], db: [[303, 305, -14]] });
        // Every key frame shows the tabs of a browser, as a contest of clips does.
        const tab = (i: number) => ({ text: `tab ${i}`, box: { x: i * 0.1, y: 0.01, width: 0.08, height: 0.02 } });
        const inBrowser = (picture: PictureTrack) =>
            new PictureTrack({ frames: picture.frames.map((frame) => ({ ...frame, words: [1, 2, 3, 4].map(tab) })) });
        const calm = look(inBrowser(seen(() => ({}))), screams);
        const his = look(inBrowser(seen((sec) => (sec > 2 && sec < 6 ? { smile: 0.4 } : {}))), screams);

        expect(calm.watching[0].say).toBe("he watches something for 10 min");
        expect(calm.scream[0].say).toBe("somebody screams in what he watches");
        expect(his.scream[0].say).toBe("he screams");
        expect(his.scream[0].score).toBeGreaterThan(2 * calm.scream[0].score);
        expect(
            look(
                seen(() => ({})),
                screams
            ).scream[0].say
        ).toBe("somebody screams, but his face stays calm");
    });

    test("a hand that comes up counts more than a head that rests on it", () => {
        const [comes] = look(seen((sec) => ({ handOnFace: sec > 4 && sec < 7 ? 0.9 : 0 })))["hand-face"];
        const [rests] = look(seen(() => ({ handOnFace: 0.9 })))["hand-face"];
        expect(comes.score).toBeGreaterThan(2 * rests.score);
    });

    test("shaking shoulders are a laugh when his face says so", () => {
        const shakes = (sec: number) => ({ bob: 6 * Math.sin(2 * Math.PI * 4.5 * sec) });
        const at15 = (change: Parameters<typeof seen>[0]) => {
            const picture = seen(change);
            const moves = Array.from({ length: 150 }, (_, i): FrameNumbers => {
                const sec = i / 15;
                return { atSec: 300.01 + sec, faces: [], movesOnly: true, stir: 0.5, ...shakes(sec) };
            });
            return new PictureTrack({
                frames: [...picture.frames.map(({ stir, bob, ...rest }) => rest), ...moves].sort(
                    (a, b) => a.atSec - b.atSec
                ),
                sparse: picture.frames.filter(({ atSec }) => atSec % 10 === 5),
            });
        };
        expect(look(at15(() => ({ smile: 0.3 })))["shoulder-shake"].length).toBeGreaterThan(0);
        expect(look(at15(() => ({})))["shoulder-shake"]).toEqual([]);
    });
});

/** His face in the corner of the webcam, and one frame every ten seconds that says how he usually sits. */
const FACE = { x: 0.8, y: 0.8, width: 0.08, height: 0.14 };
const WINDOW = { x: 0.65, y: 0.65, width: 0.35, height: 0.35 };
const faceAt = (box: typeof FACE) => ({ box, sure: 0.9 });
const usualFrames: FrameNumbers[] = Array.from({ length: LENGTH_SEC / 10 }, (_, i) => ({
    atSec: i * 10,
    faces: [faceAt(FACE)],
}));

/** Five looks a second around second 600; `where` says where his face is then, or null. */
function closeLook(where: (atSec: number) => typeof FACE | null): PictureTrack {
    const close = Array.from({ length: 100 }, (_, i): FrameNumbers => {
        const box = where(592 + i / 5);
        // Without a face the reader still looks for hands where it was, and writes that it found none.
        return { atSec: 592.1 + i / 5, window: WINDOW, ...(box ? { faces: [faceAt(box)] } : { faces: [], hands: 0 }) };
    });
    const frames = [...usualFrames, ...close].sort((a, b) => a.atSec - b.atSec);
    return new PictureTrack({ frames, sparse: usualFrames });
}

describe("a fall out of the picture", () => {
    const small = { x: 0.82, y: 0.86, width: 0.04, height: 0.07 };
    const laughing = talk({ laughter: [[598, 603, 0.9]] });
    const fallsIn = (tracks: Tracks, picture: PictureTrack) =>
        measureSignals(SIGNALS, { ...input(tracks), picture }).find(({ signal }) => signal.id === "fall-back")?.spans;

    test("begins in a laugh and is over in a moment", () => {
        const back = closeLook((atSec) => (atSec >= 600 && atSec < 602 ? small : FACE));
        const away = closeLook((atSec) => (atSec >= 600 && atSec < 603 ? null : FACE));
        expect(fallsIn(laughing, back)).toMatchObject([{ say: "he falls back in his chair for 1.8 s" }]);
        expect(fallsIn(laughing, away)).toMatchObject([{ say: "he falls out of the picture for 2.8 s" }]);
        expect(fallsIn(talk({}), back)).toEqual([]);
    });

    test("he left his chair when he is gone for long, and the next scene of the stream is no fall", () => {
        const left = closeLook((atSec) => (atSec >= 600 && atSec < 608 ? null : FACE));
        const corner = { x: 0.05, y: 0.55, width: 0.045, height: 0.08 };
        const inWindow = { ...small, x: 0.67, y: 0.67 };
        const scene = (box: typeof FACE) => closeLook((atSec) => (atSec >= 600 && atSec < 604 ? box : FACE));
        expect(fallsIn(laughing, left)).toEqual([]);
        expect(fallsIn(laughing, scene(corner))).toEqual([]);
        expect(fallsIn(laughing, scene(inWindow))).toEqual([]);
        // The same camera is smaller in this scene, and nobody moved.
        expect(
            fallsIn(
                laughing,
                closeLook(() => small)
            )
        ).toEqual([]);
    });
});

test("a poster is a state, and a calm hour of drawing is none", () => {
    const pictures = (change: (i: number) => number) => {
        const values = Array.from({ length: LENGTH_SEC * 2 }, (_, i) => change(i));
        const tracks = [{ name: "change", fromSec: 0, stepSec: 0.5, values }];
        const own = new Tracks(LENGTH_SEC, [{ fromSec: 0, toSec: LENGTH_SEC, tracks }]);
        return new StillPictureSignal().measure({ ...input(own), of: () => [] });
    };
    // The compression moves a point of the poster now and then.
    const poster = (i: number) => (i % 40 === 0 ? 1.5 : 0);
    expect(pictures(poster)).toMatchObject([{ fromSec: 0, toSec: LENGTH_SEC }]);
    expect(pictures((i) => (i < 1200 ? poster(i) : 5))).toMatchObject([{ fromSec: 0, toSec: 600 }]);
    expect(pictures((i) => 0.3 + (i % 5) / 10)).toEqual([]);
});

describe("the words of a game", () => {
    const lines = (texts: ReadonlyArray<[text: string, x: number, y: number, height: number]>) =>
        texts.map(([text, x, y, height]) => ({ text, box: { x, y, width: 0.2, height } }));
    const shown = (words: FrameNumbers["words"], from = 300, to = 320) => {
        const frames = usualFrames.map((frame) => ({
            ...frame,
            words: frame.atSec >= from && frame.atSec < to ? words : [],
        }));
        return { ...input(talk({})), picture: new PictureTrack({ frames, sparse: frames }) };
    };
    const spansOf = (signal: ClipSignal, own: Omit<SignalInput, "of">, states: readonly ClipSignal[] = SIGNALS) =>
        measureSignals([...states.filter(({ id }) => id !== signal.id), signal], own).find(
            (item) => item.signal.id === signal.id
        )?.spans;

    test("a word that is another real word is not misread", () => {
        expect(["WASTEO", "WA5TED", "wasted!"].map((line) => isWritten(line, "WASTED"))).toEqual([true, true, true]);
        expect(["WANTED", "TASTED", "WASTE"].map((line) => isWritten(line, "WASTED"))).toEqual([false, false, false]);
        expect(isWritten("SAILED", "FAILED")).toBe(false);
        expect(isWritten("Podarllo se tl zabit nepritele", "Podařilo se ti zabít nepřítele")).toBe(true);
    });

    test("count only while that game is on", () => {
        const died = shown(lines([["WASTED", 0.4, 0.45, 0.12]]));
        const during = (category: string) => new GameWordSignal([{ category, fromSec: 0, toSec: LENGTH_SEC }]);
        expect(spansOf(during("Grand Theft Auto V"), died)).toHaveLength(1);
        expect(spansOf(new GameWordSignal(), died)).toHaveLength(1);
        expect(spansOf(during("League of Legends"), died)).toEqual([]);
        expect(spansOf(during("Just Chatting"), shown(lines([["VICTORY", 0.4, 0.45, 0.12]])))).toEqual([]);
    });

    test("a slot machine is a state of its own, and only a hundred times the stake is a win", () => {
        const machine = (win: string) =>
            shown(
                lines([
                    ["VYHRAJ AZ 10000X", 0.25, 0.13, 0.05],
                    ["KREDIT V CZK", 0.14, 0.71, 0.014],
                    ["14 295,97", 0.13, 0.725, 0.014],
                    ["SÁZKA V CZK", 0.24, 0.71, 0.014],
                    ["50.00", 0.24, 0.725, 0.014],
                    ["VÝHRA V CZK", 0.35, 0.71, 0.014],
                    [win, 0.35, 0.725, 0.014],
                    ["GAME OVER", 0.4, 0.4, 0.1],
                ]),
                300,
                420
            );
        const found = (win: string, signal: ClipSignal) => spansOf(signal, machine(win))?.map(({ say }) => say);
        expect(found("1 250.00", new GamblingSignal())).toEqual(["he plays a slot machine for 2 min"]);
        expect(found("1 250.00", new BigWinSignal())).toEqual([]);
        expect(found("6 000.00", new BigWinSignal())).toEqual(["he wins 120 times his stake"]);
        // What the machine writes is no word of a game of his.
        expect(found("1 250.00", new GameWordSignal())).toEqual([]);
    });
});

describe("what was not read is not what was not there", () => {
    const FACE = { x: 0.8, y: 0.2, width: 0.06, height: 0.1 };
    const none: SignalInput = {
        durationSec: 600,
        tracks: null,
        picture: null,
        words: null,
        chat: null,
        viewers: null,
        of: () => [],
    };
    /** A face in its place in every frame; `own` changes one frame. */
    const faces = (count: number, stepSec: number, own: (i: number) => Partial<FrameNumbers> = () => ({})) =>
        Array.from({ length: count }, (_, i): FrameNumbers => {
            const face = { box: FACE, sure: 0.9, mouthGap: 0.05 + 0.01 * Math.sin(i * 1.3) };
            return { atSec: i * stepSec, faces: [face], ...own(i) };
        });

    test("an empty chat has no moment", () => {
        expect(new ChatSpikeSignal().measure({ ...none, chat: [] })).toEqual([]);
    });

    test("a face with too little to compare it with is no calm face", () => {
        // Ten frames are too few for a usual, so nothing of the face can be compared.
        const picture = new PictureTrack({ frames: faces(10, 0.2, () => ({})), sparse: faces(10, 0.2) });
        const read = faceEvidence({ picture, fromSec: 0, toSec: 2 });
        expect([read.count, read.mouth, read.smile]).toEqual([10, null, null]);
        expect(whoseVoice({ picture, of: () => [] }, 0.5, 1.5)).toBe("unseen");
    });

    test("a hand is free only where somebody looked for one", () => {
        const span = (own: (i: number) => Partial<FrameNumbers>) => {
            const frames = faces(60, 0.2, (i) => (i >= 30 && i < 40 ? { hands: 1, handOnFace: 0.9 } : own(i)));
            return new HandFaceSignal().measure({ ...none, picture: new PictureTrack({ frames }) })[0];
        };
        expect(span(() => ({ hands: 0 })).score).toBeGreaterThan(2 * span(() => ({})).score);
    });

    test("a mouth that closes in between does not stay open, and a lost reading changes nothing", () => {
        const open = (second: (i: number) => number | undefined) => {
            // Ten frames a second, so that one lost reading leaves less than a quarter of a second.
            const sparse = faces(60, 10);
            const close = faces(20, 0.1).map((frame, i) => ({
                ...frame,
                atSec: 300 + i * 0.1,
                faces: [{ box: FACE, sure: 0.9, mouthGap: i % 2 === 0 ? 0.5 : second(i) }],
            }));
            const picture = new PictureTrack({
                frames: [...sparse, ...close].sort((a, b) => a.atSec - b.atSec),
                sparse,
            });
            return new MouthShockSignal().measure({ ...none, picture });
        };
        expect(open(() => 0.05)).toEqual([]);
        expect(open(() => undefined)).toHaveLength(1);
    });

    test("the face that comes back is found beside one that was seen more often for a while", () => {
        const there = (x: number, atSec: number): FrameNumbers => ({
            atSec,
            faces: [{ box: { ...FACE, x }, sure: 0.9 }],
        });
        const video = Array.from({ length: 30 }, (_, i) => there(0.1, i * 5));
        const own = Array.from({ length: 24 }, (_, i) => there(0.8, 200 + i * 140));
        expect(findHomes({ frames: [...video, ...own], seenSec: 3600 }).map((home) => home.face.x)).toEqual([0.8]);
    });

    test("a short recording with many cuts is a film to its end", () => {
        const track = (name: string, value: (i: number) => number) => ({
            name,
            fromSec: 0,
            stepSec: 0.5,
            values: Array.from({ length: 60 }, (_, i) => value(i)),
        });
        const tracks = new Tracks(30, [
            { fromSec: 0, toSec: 30, tracks: [track("cuts", (i) => (i % 6 === 0 ? 1 : 0)), track("light", () => 0.5)] },
        ]);
        expect(new CutsceneSignal().measure({ ...none, tracks })).toHaveLength(1);
    });

    test("the dark reading just before a flash is its usual", () => {
        const track = (name: string, values: number[]) => ({ name, fromSec: 0, stepSec: 0.5, values });
        const tracks = new Tracks(1.5, [
            {
                fromSec: 0,
                toSec: 1.5,
                tracks: [track("white", [0.05, 0.8, 0.05]), track("dark", [0, 0, 0]), track("light", [0.2, 0.9, 0.2])],
            },
        ]);
        expect(new PictureChangeSignal().measure({ ...none, tracks })).toHaveLength(1);
    });

    test("a moment that is one frame long has one length in its score and in its words", () => {
        const [span] = faceSpans([{ fromSec: 1, toSec: 1, peakSec: 1, top: 4, frames: 2, isClose: true }], {
            fullZ: 4,
            fullSec: 1,
            say: (seconds) => seconds,
        });
        expect([span.toSec, span.say, span.score]).toEqual([1.5, " for 0.5 s", 0.83]);
    });

    const written = (atSec: number, ...texts: string[]): FrameNumbers => ({
        atSec,
        faces: [],
        words: texts.map((text, i) => ({ text, box: { x: 0.3, y: 0.3 + 0.1 * i, width: 0.3, height: 0.08 } })),
    });
    const onScreen = (signal: ClipSignal, frames: FrameNumbers[]) =>
        signal.measure({ ...none, picture: new PictureTrack({ frames }) });

    test("a game word that was misread the first time counts when a later reading has it", () => {
        const found = onScreen(new GameWordSignal(), [written(0, "WAXTED"), written(10, "WASTED")]);
        expect(found).toMatchObject([{ fromSec: 0, say: 'the game writes "WASTED": he died' }]);
    });

    test("a name of a viewer is no goal, and a goal is one", () => {
        const alerts = (line: string) => onScreen(new AlertSignal(), [written(0, line)]);
        expect(alerts("Cecil gifted 5 subs")).toHaveLength(1);
        expect(alerts("Goalie gifted 5 subs")).toHaveLength(1);
        expect(alerts("SUBGOAL: 5 gifted")).toEqual([]);
        expect(alerts("CÍL: gifted")).toEqual([]);
    });

    test("a new goal counts from its own numbers, and one misread goal does not", () => {
        const gifts = (...lines: string[]) =>
            onScreen(
                new SubGiftSignal(),
                lines.map((line, i) => written(i * 10, `Sub goal ${line}`))
            ).map((span) => span.say);
        expect(gifts("95/100", "95/100", "5/200", "5/200", "15/200", "15/200")).toEqual([
            "the sub goal jumps by 10, from 5 to 15",
        ]);
        expect(gifts("95/100", "95/100", "9/10", "9/10", "96/100", "96/100")).toEqual([]);
    });

    test("the same payout after a cleared machine is another win", () => {
        const slot = (atSec: number, win: number) => written(atSec, `SÁZKA 50`, `VÝHRA ${win}`, "ZŮSTATEK 900");
        const row = (frame: FrameNumbers): FrameNumbers => ({
            ...frame,
            words: frame.words?.map((word, i) => ({ ...word, box: { ...word.box, x: 0.1 + 0.3 * i, y: 0.8 } })),
        });
        const wins = (...amounts: number[]) =>
            onScreen(
                new BigWinSignal(),
                amounts.map((win, i) => row(slot(i * 10, win)))
            ).length;
        expect(wins(6000, 6000)).toBe(1);
        expect(wins(6000, 600, 6000)).toBe(1);
        expect(wins(6000, 0, 6000)).toBe(2);
        expect(amountOf("CZK 4280.5")).toBe(4280.5);
    });

    test("a dropped wish for a clip does not take the next one with it", () => {
        const asks = clipAsks("please clip this moment clip it".split(" "), [
            "please clip this moment",
            "this moment clip",
        ]);
        expect(asks.map((ask) => ask.text)).toEqual(["please clip this moment", "clip it"]);
    });

    test("the peak of a meeting lies inside it", () => {
        const at = (fromSec: number, score: number, sure: number): SignalSpan => ({
            fromSec,
            toSec: fromSec + 1,
            peakSec: fromSec,
            score,
            sure,
            say: "x",
        });
        const found: Record<string, SignalSpan[]> = {
            laugh: [at(100, 0.6, 0.9)],
            shout: [at(102, 0.8, 0.6)],
            smile: [at(104, 0.5, 0.5)],
            "arms-up": [at(104, 0.5, 0.5)],
        };
        const [meeting] = new MeetingSignal().measure({ ...none, of: (id) => found[id] ?? [] });
        expect(meeting).toMatchObject({ fromSec: 100, peakSec: 100 });
    });
});

describe("readings that must not stand for more than they show", () => {
    const FACE = { x: 0.8, y: 0.8, width: 0.08, height: 0.14 };
    const written = (atSec: number, text: string): FrameNumbers => ({
        atSec,
        faces: [],
        words: [{ text, box: { x: 0.3, y: 0.3, width: 0.3, height: 0.08 } }],
    });
    const onScreen = (signal: ClipSignal, frames: FrameNumbers[]) =>
        signal.measure({ ...input(talk({})), picture: new PictureTrack({ frames }), chat: null, of: () => [] });

    test("an alert that was misread the first time counts when a later reading has it", () => {
        const found = onScreen(new AlertSignal(), [
            written(0, "alice gift ed 5 subs"),
            written(10, "alice gifted 5 subs"),
        ]);
        expect(found).toMatchObject([{ fromSec: 0, say: "an alert of a donation or a sub shows" }]);
    });

    test("a viewer whose name begins with goal is no sub goal, and every form of the goal is one", () => {
        const gifts = (label: string) =>
            onScreen(
                new SubGiftSignal(),
                ["10/100", "10/100", "20/100", "20/100"].map((value, i) => written(i * 10, `${label} ${value}`))
            ).length;
        expect(gifts("Goalie")).toBe(0);
        expect(["SUBGOAL:", "Sub goal", "goals", "SUB GO"].map(gifts)).toEqual([1, 1, 1, 1]);
    });

    test("the words of a game count in a category whose name holds irl, and not in IRL", () => {
        const over = (category: string) =>
            onScreen(new GameWordSignal([{ category, fromSec: 0, toSec: 100 }]), [written(0, "GAME OVER")]).length;
        expect([over("Skullgirls"), over("IRL")]).toEqual([1, 0]);
    });

    test("a mix of reactions is not told as one of them", () => {
        const chat = Array.from({ length: 1200 }, (_, i) => ({
            atSec: i,
            who: `viewer${i % 7}`,
            text: "",
            kinds: [] as Array<"laugh" | "shock">,
        }));
        const burst = Array.from({ length: 5 }, (_, i) => ({
            atSec: 600 + i,
            who: `fan${i}`,
            text: "",
            kinds: [i < 3 ? ("laugh" as const) : ("shock" as const)],
        }));
        const [span] = new ChatSpikeSignal().measure({
            ...input(talk({})),
            chat: [...chat, ...burst].sort((a, b) => a.atSec - b.atSec),
            of: () => [],
        });
        expect(span).toMatchObject({ count: 5, say: "5 people in chat reacted, 3 of them laughed" });
    });

    test("a phrase with an accent and a star takes every ending, and still wants the accent", () => {
        const asked = (said: string) => clipAsks([said], ["vystřih*"]).map((ask) => ask.text);
        expect(asked("vystřihněte")).toEqual(["vystřihněte"]);
        expect(asked("vystrihnete")).toEqual([]);
    });

    test("one wide open mouth in a picture that stands alone is no mouth that stays open", () => {
        const sparse = Array.from({ length: 60 }, (_, i): FrameNumbers => {
            const mouthGap = i === 30 ? 0.5 : 0.05 + 0.01 * Math.sin(i);
            return { atSec: i * 10, faces: [{ box: FACE, sure: 0.9, mouthGap }] };
        });
        expect(onScreen(new MouthShockSignal(), sparse)).toEqual([]);
    });

    test("a face that is gone while nobody looked for a hand is no fall, and it does not end one", () => {
        const laughing = talk({ laughter: [[598, 603, 0.9]] });
        const usual = Array.from(
            { length: 120 },
            (_, i): FrameNumbers => ({ atSec: i * 10, faces: [{ box: FACE, sure: 0.9 }] })
        );
        const falls = (gone: (i: number) => Partial<FrameNumbers>) => {
            const close = Array.from({ length: 100 }, (_, i): FrameNumbers => {
                const atSec = 592.1 + i / 5;
                const isGone = atSec >= 600 && atSec < 603;
                return { atSec, faces: isGone ? [] : [{ box: FACE, sure: 0.9 }], ...(isGone ? gone(i) : {}) };
            });
            const picture = new PictureTrack({
                frames: [...usual, ...close].sort((a, b) => a.atSec - b.atSec),
                sparse: usual,
            });
            return measureSignals(SIGNALS, { ...input(laughing), picture }).find(
                ({ signal }) => signal.id === "fall-back"
            )?.spans;
        };
        expect(falls(() => ({}))).toEqual([]);
        // Two seconds of looking for hands, and then the reader gives up.
        expect(falls((i) => (i < 50 ? { hands: 0 } : {}))).toMatchObject([
            { say: "he falls out of the picture for 2.8 s" },
        ]);
    });

    test("a slow sway that a slow look cannot tell from a shake is no shake", () => {
        const picture = (perSec: number) => {
            const moves = Array.from(
                { length: 10 * perSec },
                (_, i): FrameNumbers => ({
                    atSec: 300 + i / perSec,
                    faces: [],
                    movesOnly: true,
                    stir: 0.5,
                    bob: 6 * Math.sin((2 * Math.PI * 1.2 * i) / perSec),
                })
            );
            return new PictureTrack({ frames: moves, sparse: [] });
        };
        const laughing = talk({ laughter: [[300, 310, 0.9]] });
        const shakes = (perSec: number) =>
            new ShoulderShakeSignal().measure({ ...input(laughing), picture: picture(perSec), of: () => [] });
        expect(shakes(5)).toEqual([]);
    });
});

test("two faces at one place in one picture are one visit of it", () => {
    const face = { box: { x: 0.4, y: 0.4, width: 0.1, height: 0.1 }, sure: 0.9 };
    const frames = [0, 1].map((atSec) => ({ atSec, faces: [face, face] }));
    expect(findHomes({ frames, seenSec: 0 })).toEqual([]);
});
