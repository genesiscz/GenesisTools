import { type FactOf, type FactsFile, factsOf } from "../facts";
import { findPauses } from "../moments";
import { median, motionOver } from "../motion";
import { scaleOf } from "../signal";
import { type SignalId as MeasuredId, SIGNALS } from "../signals";

/** One stretch in which a signal shows. `score` is how strong it is and `sure` how much the measuring can be trusted. */
export interface SignalSpan {
    fromSec: number;
    toSec: number;
    peakSec: number;
    /** 0..1 */
    score: number;
    /** 0..1 */
    sure: number;
    /** What happened, for a person: "somebody laughs for 1.4 s". */
    say: string;
}

export interface SignalSource {
    /** What a person calls it, after "the strongest": "laugh". */
    noun: string;
    /** When it shows: "somebody laughs". */
    phrase: string;
    /** When it never shows: "nobody laughs". */
    none: string;
    /** Every stretch, the weak ones too, because "the strongest laugh has 40%" is an answer. */
    spans(facts: FactsFile): SignalSpan[];
}

const share = (value: number) => Math.min(1, Math.max(0, value));

/** Neighbours in time as one stretch: the strongest of them is its peak. */
export function joinSpans(spans: readonly SignalSpan[], gapSec: number): SignalSpan[] {
    const joined: SignalSpan[] = [];

    for (const span of [...spans].sort((a, b) => a.fromSec - b.fromSec)) {
        const last = joined.at(-1);

        if (last && span.fromSec - last.toSec <= gapSec) {
            const top = span.score > last.score ? span : last;
            Object.assign(last, { ...top, fromSec: last.fromSec, toSec: Math.max(last.toSec, span.toSec) });
        } else {
            joined.push({ ...span });
        }
    }

    return joined;
}

function sound(label: FactOf<"sound">["label"], words: Omit<SignalSource, "spans">): SignalSource {
    return {
        ...words,
        spans: (facts) =>
            joinSpans(
                factsOf(facts, "sound")
                    .filter((fact) => fact.label === label)
                    .map(({ fromSec, toSec, score }) => ({
                        fromSec,
                        toSec,
                        peakSec: fromSec,
                        score: share(score),
                        // The classifier answers for a second of sound, so a short hit is a guess.
                        sure: toSec - fromSec >= 0.9 ? 0.9 : 0.6,
                        say: "",
                    })),
                0.6
            ).map((span) => ({ ...span, say: `${words.phrase} for ${(span.toSec - span.fromSec).toFixed(1)} s` })),
    };
}

/** From here on the voice stands out from the clip; 5 spreads above the usual is as loud as it gets. */
const LOUD_FROM_Z = 1;
const LOUD_TOP_Z = 5;
const MOUTH = { nearSec: 0.45, frames: 20, floor: 0.08, topZ: 7, leastHits: 2 };
/** The face of a person who leans in grows by a tenth and more; half as large again is nose on the screen. */
const LEAN = { from: 1.08, top: 1.5, joinSec: 0.8 };

function mouths(facts: FactsFile): SignalSpan[] {
    const seen = factsOf(facts, "head").flatMap(({ atSec, mouthOpen }) =>
        mouthOpen === null ? [] : [{ atSec, mouthOpen }]
    );

    if (seen.length < MOUTH.frames) {
        return [];
    }

    const scale = scaleOf(
        seen.map((item) => item.mouthOpen),
        MOUTH.floor
    );
    // One frame of speech reaches the same number as a shout. Only a mouth that stays open counts.
    return joinSpans(
        seen
            .map(({ atSec, mouthOpen }) => ({
                fromSec: atSec,
                toSec: atSec,
                peakSec: atSec,
                score: share(scale(mouthOpen).z / MOUTH.topZ),
                sure: 0.7,
                say: "his mouth opens wide",
            }))
            .filter((span) => span.score >= 0.25),
        MOUTH.nearSec
    ).filter((span) => span.toSec > span.fromSec);
}

function leaning(facts: FactsFile): SignalSpan[] {
    const heads = factsOf(facts, "head").sort((a, b) => a.atSec - b.atSec);
    const usual = median(heads.map((head) => head.box.height));

    if (heads.length < MOUTH.frames || usual <= 0) {
        return [];
    }

    return joinSpans(
        heads
            .map(({ atSec, box }) => ({ atSec, grown: box.height / usual }))
            .filter(({ grown }) => grown >= LEAN.from)
            .map(({ atSec, grown }) => ({
                fromSec: atSec,
                toSec: atSec,
                peakSec: atSec,
                score: share((grown - 1) / (LEAN.top - 1)),
                sure: 0.6,
                say: `he leans in, and his face is ${grown.toFixed(1)} times as large as usual`,
            })),
        LEAN.joinSec
    );
}

function moving(facts: FactsFile): SignalSpan[] {
    const all = motionOver(facts, { x: 0, y: 0, width: 1, height: 1 });
    const scale = scaleOf(
        all.map((item) => item.amount),
        1
    );
    return joinSpans(
        all
            .map(({ atSec, amount }) => ({
                fromSec: atSec,
                toSec: atSec + 0.5,
                peakSec: atSec,
                score: share(scale(amount).z / 8),
                sure: 0.6,
                say: "the whole picture changes at once",
            }))
            .filter((span) => span.score >= 0.2),
        0.5
    );
}

/** What the scan finds without the signals of the streamer. */
const SCANNED = {
    laugh: sound("laugh", { noun: "laugh", phrase: "somebody laughs", none: "nobody laughs" }),
    shout: sound("shout", { noun: "shout", phrase: "somebody shouts", none: "nobody shouts" }),
    applause: sound("applause", { noun: "applause", phrase: "people clap", none: "nobody claps" }),
    music: sound("music", { noun: "music", phrase: "music plays", none: "no music plays" }),
    loud: {
        noun: "loud moment",
        phrase: "the voice gets much louder than usual",
        none: "the voice never gets louder than usual",
        spans: (facts) =>
            joinSpans(
                factsOf(facts, "loudness")
                    .filter((fact) => fact.z >= LOUD_FROM_Z)
                    .map(({ atSec, z }) => ({
                        fromSec: atSec,
                        toSec: atSec,
                        peakSec: atSec,
                        score: share(z / LOUD_TOP_Z),
                        sure: 0.9,
                        say: "the voice gets much louder than usual",
                    })),
                0.6
            ),
    },
    chat: {
        noun: "chat spike",
        phrase: "the chat writes far more than usual",
        none: "the chat stays as it is",
        spans: (facts) =>
            factsOf(facts, "chat-spike").map(({ fromSec, toSec, people, z }) => ({
                fromSec,
                toSec,
                peakSec: fromSec,
                score: share(0.6 * Math.min(1, people / 20) + 0.4 * Math.min(1, z / 6)),
                sure: 0.9,
                say: `${people} people write in chat`,
            })),
    },
    mouth: {
        noun: "open mouth",
        phrase: "his mouth stays wide open",
        none: "his mouth never stays open",
        spans: mouths,
    },
    lean: {
        noun: "lean to the screen",
        phrase: "he leans to the screen",
        none: "he never leans in",
        spans: leaning,
    },
    motion: {
        noun: "change of the picture",
        phrase: "the picture changes at once",
        none: "the picture stays calm",
        spans: moving,
    },
    pause: {
        noun: "silence after a sentence",
        phrase: "he finishes a sentence and then says nothing",
        none: "nobody stops after a sentence",
        spans: (facts) =>
            findPauses(facts).map(({ fromSec, toSec }) => ({
                fromSec,
                toSec,
                peakSec: fromSec,
                score: share(0.3 + (toSec - fromSec) * 0.12),
                sure: 0.7,
                say: `the sentence ends there and ${(toSec - fromSec).toFixed(1)} s pass without a word`,
            })),
    },
} satisfies Record<string, SignalSource>;

type ScannedId = keyof typeof SCANNED;
/** The signals that conditions can ask for: those of the registry (signals/index.ts), and what every scan knows. */
export type SignalId = ScannedId | MeasuredId;

const isScanned = (id: string): id is ScannedId => id in SCANNED;

const wasMeasured = (facts: FactsFile) => facts.sensors.some((sensor) => sensor.id === "signals");

/** The signals that can be read on this clip. One that only the measuring knows is left out until it has run. */
export function signalIds(facts: FactsFile): SignalId[] {
    const scanned = Object.keys(SCANNED).filter(isScanned);
    const measured: SignalId[] = wasMeasured(facts) ? SIGNALS.map((signal) => signal.id) : [];
    return [...new Set<SignalId>([...scanned, ...measured])];
}

/**
 * Where a condition reads a signal. A laugh and a shout are in both: the measured one knows whose laugh it is, and the
 * scanned one stands in for it as long as an older app has read the clip.
 */
export function signalSource(id: SignalId): SignalSource {
    const scanned = isScanned(id) ? SCANNED[id] : null;
    const measured = SIGNALS.find((signal) => signal.id === id);
    const words = measured?.words ?? scanned;

    if (!words) {
        throw new Error(`No signal is called ${id}`);
    }

    return {
        ...words,
        spans(facts) {
            return measured && (wasMeasured(facts) || !scanned)
                ? factsOf(facts, "signal").filter((fact) => fact.id === id)
                : (scanned?.spans(facts) ?? []);
        },
    };
}
