import {
    overlapsVoiceSource,
    ownerKey,
    type SampleId,
    sourceClockMs,
    type VoiceOwner,
    type VoiceSample,
} from "@genesiscz/utils/meetings/voice-library";
import { addVector, dot, unit } from "../embedding/vectors";

/** A person's average can doubt another person's sample from this many samples on. */
const RIVAL_SAMPLES = 5;

/** From this many samples on, the samples of a person that somebody heard are an average. One sample is only itself. */
const HEARD_SAMPLES = 2;

type SamePerson = (a: VoiceOwner, b: VoiceOwner) => boolean;

interface Row {
    sample: VoiceSample;
    vector: number[];
}

interface Voice {
    owner: VoiceOwner;
    rows: Row[];
    sum: number[];
}

function sameSound(a: VoiceSample, b: VoiceSample): boolean {
    // A whole voice holds the sound of every line its person has on that side of the recording.
    if ((a.origin === "voice" || b.origin === "voice") && a.sourceSha === b.sourceSha && a.seat === b.seat) {
        return ownerKey(a.owner) === ownerKey(b.owner);
    }

    return overlapsVoiceSource(a, {
        ...b.source,
        fromSec: b.fromSec,
        toSec: b.toSec,
        offsetMs: sourceClockMs(b.source),
    });
}

/** How close a sample is to the average of a person's samples, and of how many, without those cut from the same sound. */
function closeness(row: Row, { rows, sum }: Voice, least: number): { score: number; samples: number } | undefined {
    if (sum.length !== row.vector.length) {
        return undefined;
    }

    const others = [...sum];
    let samples = rows.length;
    for (const other of rows) {
        if (other === row || sameSound(other.sample, row.sample)) {
            addVector(others, other.vector, -1);
            samples--;
        }
    }

    const average = samples >= least ? unit(others) : undefined;
    return average && { score: dot(average, row.vector), samples };
}

function rowsOf(samples: readonly VoiceSample[]): Row[] {
    return samples.flatMap((sample) => {
        const vector = unit(sample.embedding);
        return vector ? [{ sample, vector }] : [];
    });
}

function voicesOf(rows: readonly Row[], same: SamePerson): Voice[] {
    const people: Voice[] = [];
    for (const row of rows) {
        const { sample, vector } = row;
        const known = people.find(({ owner, sum }) => sum.length === vector.length && same(owner, sample.owner));
        if (known) {
            known.rows.push(row);
            addVector(known.sum, vector, 1);
        } else {
            people.push({ owner: sample.owner, rows: [row], sum: [...vector] });
        }
    }

    return people;
}

/**
 * The samples that sound like another person, each with that person: the voice is nearer to the average of another
 * person's samples (five or more) than to the average of its own person's other samples. No threshold and no truth is
 * used. The only sample of a person is never doubted, because nothing says what that person sounds like.
 */
export function doubtfulSamples(samples: readonly VoiceSample[], same: SamePerson): Map<SampleId, VoiceOwner> {
    const people = voicesOf(rowsOf(samples), same);
    const doubtful = new Map<SampleId, VoiceOwner>();
    for (const person of people) {
        for (const row of person.rows) {
            const own = closeness(row, person, 1);
            if (own === undefined) {
                continue;
            }

            let nearest = own.score;
            for (const rival of people) {
                const other = rival === person ? undefined : closeness(row, rival, RIVAL_SAMPLES);
                if (other !== undefined && other.score > nearest) {
                    nearest = other.score;
                    doubtful.set(row.sample.id, rival.owner);
                }
            }
        }
    }

    return doubtful;
}

/** The person whose heard samples a sample is nearest to, and how many samples that is. */
interface NearestHeard {
    owner: VoiceOwner;
    samples: number;
    /** It is the sample's own person. */
    own: boolean;
}

/**
 * Each sample that nobody heard, with the person whose heard samples it is nearest to. A sample whose own person has
 * fewer than two of them is not in the result, because nothing says what that person sounds like.
 */
function nearestHeard(
    samples: readonly VoiceSample[],
    { same, heard }: { same: SamePerson; heard: (sample: VoiceSample) => boolean }
): Map<SampleId, NearestHeard> {
    const { yes = [], no = [] } = Object.groupBy(rowsOf(samples), ({ sample }) => (heard(sample) ? "yes" : "no"));
    const people = voicesOf(yes, same);
    return new Map(
        no.flatMap((row) => {
            const near = people
                .flatMap((person) => {
                    const found = closeness(row, person, HEARD_SAMPLES);
                    return found ? [{ ...found, owner: person.owner, own: same(person.owner, row.sample.owner) }] : [];
                })
                .sort((a, b) => b.score - a.score || Number(b.own) - Number(a.own));
            const [first] = near;
            return first && near.some(({ own }) => own)
                ? [[row.sample.id, { owner: first.owner, samples: first.samples, own: first.own }] as const]
                : [];
        })
    );
}

/** What the library says about the voice of one sample. */
export interface SampleJudgement {
    /** It sounds like this other person, so it counts for nobody. */
    soundsLike?: VoiceOwner;
    /** Its answer was about other lines, and nothing else says whose voice it is, so it counts for nobody. */
    otherLine?: true;
    /** It was compared with this many heard samples: those of `soundsLike`, or else those of its own person. */
    nearHeard?: number;
    /** A check doubts it, and a person who heard it, or its person's heard samples, say otherwise. Good for a guess only. */
    settled?: true;
}

/**
 * The judgement of each sample that has one. The samples that a person heard decide where they can: a sample nobody
 * heard belongs to the person whose heard samples it is nearest to. Only without two heard samples of its own person do
 * the other checks decide (`otherLine`, `doubtfulSamples`). A sample that counts for nobody doubts no other one.
 */
export function judgeSamples(
    samples: readonly VoiceSample[],
    options: {
        same: SamePerson;
        heard: (sample: VoiceSample) => boolean;
        otherLine: (sample: VoiceSample) => boolean;
    }
): Map<SampleId, SampleJudgement> {
    const near = nearestHeard(samples, options);
    const judged = new Map<SampleId, SampleJudgement>();
    const counted: VoiceSample[] = [];
    for (const sample of samples) {
        const nearest = near.get(sample.id);
        const otherLine = options.otherLine(sample);
        if (nearest && !nearest.own) {
            judged.set(sample.id, {
                soundsLike: nearest.owner,
                nearHeard: nearest.samples,
                ...(otherLine ? { otherLine } : {}),
            });
            continue;
        }

        const settles = !!nearest || options.heard(sample);
        if (otherLine && !settles) {
            judged.set(sample.id, { otherLine });
            continue;
        }

        if (nearest || otherLine) {
            judged.set(sample.id, {
                ...(nearest ? { nearHeard: nearest.samples } : {}),
                ...(otherLine ? { settled: true } : {}),
            });
        }

        counted.push(sample);
    }

    const settled = new Set(
        counted.filter((sample) => near.has(sample.id) || options.heard(sample)).map(({ id }) => id)
    );
    for (const [id, soundsLike] of doubtfulSamples(counted, options.same)) {
        judged.set(id, settled.has(id) ? { ...judged.get(id), settled: true } : { soundsLike });
    }

    return judged;
}
