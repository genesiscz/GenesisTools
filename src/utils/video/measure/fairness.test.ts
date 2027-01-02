import { expect, test } from "bun:test";
import type { Channel, Span } from "./channel";
import type { Turn } from "./detector";
import { gatherEvidence } from "./evidence";
import { FAIRNESS, type FairnessId, fairnessOf, fairOf, type ReaderFairnessId, type Verdict } from "./fairness";

const turn = (speaker: string, fromSec: number, toSec: number): Turn => ({ speaker, fromSec, toSec });

/** The width of a face for 60 s, ten frames a second. */
function face(shots: readonly Span[]): Channel {
    const count = 600;
    return {
        name: "face.width",
        of: "face:1",
        clock: {
            kind: "frames",
            atSec: Float64Array.from({ length: count }, (_, i) => i / 10),
            isRepeat: new Uint8Array(count),
            shots,
        },
        values: new Float64Array(count).fill(300),
        noise: 1,
    };
}

const answerOf = (checks: ReturnType<typeof fairnessOf>, id: FairnessId) => checks.find((check) => check.id === id);
const allYes = Object.fromEntries(
    Object.entries(FAIRNESS)
        .filter(([, { by }]) => by === "reader")
        .map(([id]) => [id, { answer: "yes", because: "looked" }])
) as Record<ReaderFairnessId, Verdict>;

test("a comparison is fair only when code and a reader said yes to everything", () => {
    const evidence = gatherEvidence({
        channels: [face([{ fromSec: 0, toSec: 60 }])],
        turns: [turn("A", 0, 30), turn("B", 30, 34)],
        faceOf: { A: "face:1" },
    });
    const open = fairnessOf(evidence, "speaker:A");
    expect(open.filter(({ answer }) => answer === "yes").map(({ id }) => id)).toEqual(["enough-speech", "one-shot"]);
    expect(fairOf(open)).toEqual({ answer: "unknown", because: "6 of 8 questions are open" });
    expect(fairOf(fairnessOf(evidence, "speaker:A", { answers: allYes })).answer).toBe("yes");
    const chat: Verdict = { answer: "no", because: "a chat beside an accusation" };
    expect(fairOf(fairnessOf(evidence, "speaker:A", { answers: { ...allYes, "same-stakes": chat } }))).toEqual(chat);
});

test("four seconds of speech are too few, and the voice of another one does not count", () => {
    const evidence = gatherEvidence({ channels: [], turns: [turn("A", 0, 30), turn("B", 4, 30)] });
    const check = answerOf(fairnessOf(evidence, "speaker:A"), "enough-speech");
    expect(check).toMatchObject({ answer: "no", because: "this speaker speaks alone for 4 s in all, 10 s are needed" });
});

test("another shot breaks the comparison, and a face that nobody saw leaves the question open", () => {
    const turns = [turn("A", 0, 30)];
    const shots = [
        { fromSec: 0, toSec: 12 },
        { fromSec: 12, toSec: 60 },
    ];
    const seen = gatherEvidence({ channels: [face(shots)], turns, faceOf: { A: "face:1" } });
    expect(answerOf(fairnessOf(seen, "speaker:A", { moment: { fromSec: 5, toSec: 6 } }), "one-shot")).toMatchObject({
        answer: "no",
        because: "this speaker is in 2 shots, and 12 s of it are in the shot of this moment",
    });
    const heard = gatherEvidence({ channels: [], turns });
    expect(answerOf(fairnessOf(heard, "speaker:A"), "one-shot")?.answer).toBe("unknown");
    expect(fairnessOf(heard, "sound")).toEqual([]);
});

test("laughter in the speech ends the comparison, until a person who listened says otherwise", () => {
    const count = 60;
    const laugh: Channel = {
        name: "sound.laugh",
        of: "sound",
        clock: { kind: "steps", fromSec: 0.5, stepSec: 1, count, windowSec: 1 },
        values: Float64Array.from({ length: count }, (_, i) => (i >= 10 && i < 13 ? 0.9 : 0.1)),
        noise: 0.01,
    };
    const evidence = gatherEvidence({ channels: [laugh], turns: [turn("A", 0, 30), turn("B", 30, 60)] });
    const sound = (moment: Span, clean?: Verdict) =>
        answerOf(
            fairnessOf(evidence, "speaker:A", { moment, answers: clean ? { "clean-sound": clean } : {} }),
            "clean-sound"
        );
    const laughed = { answer: "no", because: "laughter is heard in 30% of what this speaker says here" } as const;
    expect(sound({ fromSec: 5, toSec: 15 })).toMatchObject(laughed);
    // No laughter says nothing about music or noise.
    expect(sound({ fromSec: 15, toSec: 25 })?.answer).toBe("unknown");

    const offered: Verdict = { answer: "unknown", because: "a model said so", offered: "yes" };
    expect(sound({ fromSec: 5, toSec: 15 }, offered)).toMatchObject(laughed);
    expect(sound({ fromSec: 5, toSec: 15 }, { answer: "yes", because: "a door" })?.answer).toBe("yes");
});
