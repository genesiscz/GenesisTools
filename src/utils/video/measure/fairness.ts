import type { Span, Subject } from "./channel";
import { type Evidence, isMissing } from "./detector";
import { ownTurns, speakerOf } from "./evidence";
import { LAUGH_SCORE, spansOver } from "./heard";
import { inside, isInside, lengthOf } from "./spans";

/**
 * Whether a moment of a speaker may be compared with the other moments of the same speaker. Small talk is no measure for
 * an accusation. `no` is the reason that a plain "no" gives.
 */
export const FAIRNESS = {
    "enough-speech": { by: "code", asks: "Is there enough speech of this speaker alone to know what is usual?" },
    "one-shot": { by: "code", asks: "Does one camera shot show this speaker all the time?" },
    "same-sitting": {
        by: "reader",
        asks: "Was all of it recorded at one time, with the same microphone?",
        no: "it was not all recorded at one time with the same microphone",
    },
    "clean-sound": {
        by: "reader",
        asks: "Is there no music, laughter or noise under the speech?",
        no: "there is music, laughter or noise under the speech",
    },
    "same-talk": {
        by: "reader",
        asks: "Is it the same kind of talk, such as answers beside answers and no prepared speech?",
        no: "it is not the same kind of talk",
    },
    "same-topic": {
        by: "reader",
        asks: "Is it about the same or a comparable topic?",
        no: "it is about a topic that does not compare",
    },
    "same-stakes": {
        by: "reader",
        asks: "Is as much at stake for the speaker in both, and not a chat beside an accusation?",
        no: "not as much is at stake for the speaker in both",
    },
    "same-effort": {
        by: "reader",
        asks: "Does it take the same effort, and is neither part read aloud?",
        no: "it does not take the same effort, or a part is read aloud",
    },
} as const satisfies Record<string, { by: "code"; asks: string } | { by: "reader"; asks: string; no: string }>;

export type FairnessId = keyof typeof FAIRNESS;
export type ReaderFairnessId = {
    [Id in FairnessId]: (typeof FAIRNESS)[Id]["by"] extends "reader" ? Id : never;
}[FairnessId];

export interface Verdict {
    answer: "yes" | "no" | "unknown";
    because: string;
    /** What a model answered while no person agreed: then the answer itself stays "unknown". */
    offered?: "yes" | "no" | "unknown";
}

export interface Check extends Verdict {
    id: FairnessId;
    by: "code" | "reader";
    asks: string;
}

/** The median pitch of a speaker settles after about 10 s of speech (arantes-2017). */
const LEAST_SPEECH_SEC = 10;

function enoughSpeech({ turns }: Evidence, speaker: string): Verdict {
    if (!turns) {
        return { answer: "unknown", because: "nobody said who speaks when" };
    }

    const sec = ownTurns(turns, speaker).reduce((sum, turn) => sum + lengthOf(turn), 0);
    return {
        answer: sec >= LEAST_SPEECH_SEC ? "yes" : "no",
        because: `this speaker speaks alone for ${Math.floor(sec)} s in all, ${LEAST_SPEECH_SEC} s are needed`,
    };
}

function oneShot(evidence: Evidence, of: Subject, speaker: string, moment: Span | undefined): Verdict {
    const face = evidence.channel("face.width", of);

    if (isMissing(face) || face.clock.kind === "steps") {
        return { answer: "unknown", because: isMissing(face) ? face.missing : "the picture was not read" };
    }

    const own = ownTurns(evidence.turns ?? [], speaker);
    const used = face.clock.shots.filter((shot) => inside(own, shot).length > 0);

    if (used.length <= 1) {
        return { answer: "yes", because: "this speaker is in one shot" };
    }

    const here = moment && used.find((shot) => isInside(shot, moment.fromSec));
    const sec = here ? inside(own, here).reduce((sum, span) => sum + lengthOf(span), 0) : 0;
    return {
        answer: "no",
        because: `this speaker is in ${used.length} shots${here ? `, and ${sec.toFixed(0)} s of it are in the shot of this moment` : ""}`,
    };
}

/** Chosen, and not fitted to any recording: the laughs themselves are cut out, but the soft ones beside them are not. */
const MOST_LAUGHTER = 0.1;

/** Laughter in the speech ends a comparison; that there is none says nothing about music and noise. */
export function laughterUnder(evidence: Evidence, speaker: string, moment?: Span): Verdict | undefined {
    const laughs = evidence.channel("sound.laugh", "sound");

    if (isMissing(laughs) || !evidence.turns) {
        return undefined;
    }

    const own = ownTurns(evidence.turns, speaker);
    const here = moment ? inside(own, moment) : own;
    const secOf = (spans: readonly Span[]): number => spans.reduce((sum, span) => sum + lengthOf(span), 0);
    const laughed = secOf(spansOver(laughs, LAUGH_SCORE).flatMap((span) => inside(here, span)));
    const share = laughed / secOf(here);
    return share >= MOST_LAUGHTER
        ? { answer: "no", because: `laughter is heard in ${Math.round(100 * share)}% of what this speaker says here` }
        : undefined;
}

/** Each question with its answer. What only a reader can know stays unknown until somebody answers it. */
export function fairnessOf(
    evidence: Evidence,
    of: Subject,
    { moment, answers = {} }: { moment?: Span; answers?: Partial<Record<ReaderFairnessId, Verdict>> } = {}
): Check[] {
    const speaker = speakerOf(of);

    if (speaker === null) {
        return [];
    }

    const heard = answers["clean-sound"];
    const read: Record<FairnessId, Verdict | undefined> = {
        "same-sitting": undefined,
        "same-talk": undefined,
        "same-topic": undefined,
        "same-stakes": undefined,
        "same-effort": undefined,
        ...answers,
        // A person who listened knows better than the classifier, and a model that nobody agreed with does not.
        "clean-sound":
            heard && heard.answer !== "unknown" ? heard : (laughterUnder(evidence, speaker, moment) ?? heard),
        "enough-speech": enoughSpeech(evidence, speaker),
        "one-shot": oneShot(evidence, of, speaker, moment),
    };
    return (Object.keys(FAIRNESS) as FairnessId[]).map((id) => ({
        id,
        by: FAIRNESS[id].by,
        asks: FAIRNESS[id].asks,
        ...(read[id] ?? { answer: "unknown", because: "a person or a model has to look" }),
    }));
}

/** One "no" ends the comparison, and "yes" needs every answer. */
export function fairOf(checks: readonly Check[]): Verdict {
    const no = checks.filter(({ answer }) => answer === "no");
    const open = checks.filter(({ answer }) => answer === "unknown");

    if (no.length > 0) {
        return { answer: "no", because: no.map(({ because }) => because).join("; ") };
    }

    return open.length > 0 || checks.length === 0
        ? { answer: "unknown", because: open.length === 1 ? "1 question is open" : `${open.length} questions are open` }
        : { answer: "yes", because: "every question was answered with yes" };
}
