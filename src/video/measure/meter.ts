import {
    type Check,
    FAIRNESS,
    fairnessOf,
    fairOf,
    type ReaderFairnessId,
    type Verdict,
} from "@genesiscz/utils/video/measure/fairness";
import { leanOf, type Meter, type Tested } from "@genesiscz/utils/video/measure/meter/lean";
import { type Moment, momentsOf } from "@genesiscz/utils/video/measure/meter/moment";
import { signsOf } from "@genesiscz/utils/video/measure/meter/sign";
import { type Known, testOf } from "@genesiscz/utils/video/measure/meter/truth";
import type { ReadingsFile } from "@genesiscz/utils/video/measure/run";
import { readoutCommand } from "./name";
import {
    type Analysis,
    type FairAnswer,
    listAnalyses,
    loadNotes,
    loadReadings,
    type Notes,
    type OpenQuestion,
    type Question,
    saveNotes,
} from "./store";
import { measuredTalk, type Talk, talkOf } from "./talk";

export interface Metered {
    moment: Moment;
    checks: Check[];
    meter: Meter;
}

/** An answer that only a model gave stays open: the meter is opened by a person. */
function heldAnswers(saved: Readonly<Record<string, FairAnswer>>): Partial<Record<ReaderFairnessId, Verdict>> {
    return Object.fromEntries(
        Object.entries(saved).map(([id, { answer, because, by, agreed }]) => [
            id,
            by.kind === "person" || agreed
                ? { answer, because }
                : {
                      answer: "unknown",
                      because: `${by.model} says ${answer} (${because}), and no person agreed yet`,
                      offered: answer,
                  },
        ])
    );
}

interface Judged {
    file: ReadingsFile;
    talk: Pick<Talk, "turns" | "words" | "exchanges" | "evidence">;
    notes: Pick<Notes, "fairness" | "marks">;
    tested: Tested;
}

/** Every moment of every speaker with its meter, in the order of the movie and never in the order of the meter. */
export function metersOf({ file, talk, notes, tested }: Judged): Metered[] {
    const moments = momentsOf(talk);
    return moments.map((moment) => {
        // The meter holds no clue of a face, so a change of the camera is nothing to it; "same-sitting" asks for the microphone.
        const checks = fairnessOf(talk.evidence, moment.of, {
            moment,
            answers: heldAnswers(notes.fairness[moment.of] ?? {}),
        }).filter(({ id }) => id !== "one-shot");
        const signs = signsOf({ evidence: talk.evidence, file, marks: notes.marks }, moment, moments);
        return { moment, checks, meter: leanOf({ signs, fair: fairOf(checks), moments: moments.length, tested }) };
    });
}

const NOT_TESTED: Tested = { moments: 0, people: 0, hitRate: null };

function metersWith(analysis: Analysis, talk: Talk, tested: Tested): Metered[] {
    const file = loadReadings(analysis.id);

    if (!file) {
        throw new Error(`Nothing is measured yet: ${readoutCommand("run")} ${analysis.id}`);
    }

    return metersOf({ file, talk, notes: loadNotes(analysis.id), tested });
}

/** What the meter shows, as a number for the test: the point, or nothing when the comparison is open. */
const pointOf = (meter: Meter): number | null => (meter.state === "leans" ? meter.value : null);

/** The meter of every analysis with known truths, against these truths. */
export async function testedMeter(analyses: readonly Analysis[] = listAnalyses()): Promise<Tested> {
    const known: Known[] = [];

    for (const analysis of analyses) {
        const { truths } = loadNotes(analysis.id);

        if (truths.length === 0 || !loadReadings(analysis.id)) {
            continue;
        }

        const metered = metersWith(analysis, await measuredTalk(analysis), NOT_TESTED);

        for (const { moment: id, truth } of truths) {
            const one = metered.find(({ moment }) => moment.id === id);

            if (one) {
                const speaker = one.moment.of.replace("speaker:", "");
                known.push({
                    sitting: `${analysis.id}/${speaker}`,
                    person: analysis.people[speaker]?.name ?? `${analysis.id}/${speaker}`,
                    truth,
                    meter: pointOf(one.meter),
                });
            }
        }
    }

    return testOf(known);
}

/** With a talk that is read already, its passes are not read a second time. */
export const metersOfAnalysis = async (analysis: Analysis, talk?: Talk): Promise<Metered[]> =>
    metersWith(analysis, talk ?? (await measuredTalk(analysis)), await testedMeter());

export interface TruthAsk {
    moment: string;
    truth: "lie" | "true";
    source: string;
}

/** Saves what somebody knows about a moment; the newest word about a moment wins. */
export async function saveTruth(analysis: Analysis, { moment, truth, source }: TruthAsk): Promise<void> {
    const moments = momentsOf(await talkOf(analysis, { savedOnly: true }));

    if (!moments.some(({ id }) => id === moment)) {
        throw new Error(`There is no moment ${moment} (${readoutCommand("meter")} ${analysis.id})`);
    }

    const notes = loadNotes(analysis.id);
    const truths = notes.truths.filter((one) => one.moment !== moment);
    saveNotes(analysis.id, { ...notes, truths: [...truths, { moment, truth, source, at: new Date().toISOString() }] });
}

/** What a person answers about a moment, with the answer that counts now: an answer can be changed. */
export const questionsOf = (checks: readonly Check[]): Question[] =>
    checks
        .filter(({ by }) => by === "reader")
        .map(({ id, answer, because, offered = null }) => ({
            id,
            asks: FAIRNESS[id].asks,
            because,
            offered,
            answer: answer === "unknown" ? null : answer,
        }));

/** The questions that are still open for a moment, with what each one asks. */
export const openOf = (checks: readonly Check[]): OpenQuestion[] =>
    checks
        .filter(({ answer }) => answer === "unknown")
        .map(({ id, because, offered = null }) => ({ id, asks: FAIRNESS[id].asks, because, offered }));
