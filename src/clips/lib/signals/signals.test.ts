import { describe, expect, test } from "bun:test";
import { isWritten } from "../screen-words";
import { BigWinSignal, GamblingSignal } from "./gambling";
import { GameWordSignal } from "./game-word";
import { SIGNALS } from "./index";
import { type FrameNumbers, PictureTrack } from "./picture-track";
import { measureSignals } from "./registry";
import { StillPictureSignal } from "./still-picture";
import { Tracks } from "./tracks";
import type { ClipSignal, SignalInput } from "./types";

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
        return new PictureTrack(
            [...sparse, ...close].sort((a, b) => a.atSec - b.atSec),
            sparse
        );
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
            new PictureTrack(picture.frames.map((frame) => ({ ...frame, words: [1, 2, 3, 4].map(tab) })));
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
            return new PictureTrack(
                [...picture.frames.map(({ stir, bob, ...rest }) => rest), ...moves].sort((a, b) => a.atSec - b.atSec),
                picture.frames.filter(({ atSec }) => atSec % 10 === 5)
            );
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
        return { atSec: 592.1 + i / 5, window: WINDOW, faces: box ? [faceAt(box)] : [] };
    });
    const frames = [...usualFrames, ...close].sort((a, b) => a.atSec - b.atSec);
    return new PictureTrack(frames, usualFrames);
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
        return { ...input(talk({})), picture: new PictureTrack(frames, frames) };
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
