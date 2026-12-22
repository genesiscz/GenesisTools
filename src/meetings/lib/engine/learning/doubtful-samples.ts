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

/** How close a sample is to the average of a person's samples, without those cut from the same sound. */
function closeness(row: Row, { rows, sum }: Voice, least: number): number | undefined {
    if (sum.length !== row.vector.length) {
        return undefined;
    }

    const others = [...sum];
    let count = rows.length;
    for (const other of rows) {
        if (other === row || sameSound(other.sample, row.sample)) {
            addVector(others, other.vector, -1);
            count--;
        }
    }

    const average = count >= least ? unit(others) : undefined;
    return average && dot(average, row.vector);
}

/**
 * The samples that sound like another person, each with that person: the voice is nearer to the average of another
 * person's samples (five or more) than to the average of its own person's other samples. No threshold and no truth is
 * used. The only sample of a person is never doubted, because nothing says what that person sounds like.
 */
export function doubtfulSamples(
    samples: readonly VoiceSample[],
    same: (a: VoiceOwner, b: VoiceOwner) => boolean
): Map<SampleId, VoiceOwner> {
    const people: Voice[] = [];
    for (const sample of samples) {
        const vector = unit(sample.embedding);
        if (!vector) {
            continue;
        }

        const known = people.find(({ owner, sum }) => sum.length === vector.length && same(owner, sample.owner));
        if (known) {
            known.rows.push({ sample, vector });
            addVector(known.sum, vector, 1);
        } else {
            people.push({ owner: sample.owner, rows: [{ sample, vector }], sum: [...vector] });
        }
    }

    const doubtful = new Map<SampleId, VoiceOwner>();
    for (const person of people) {
        for (const row of person.rows) {
            const own = closeness(row, person, 1);
            if (own === undefined) {
                continue;
            }

            let nearest = own;
            for (const rival of people) {
                const score = rival === person ? undefined : closeness(row, rival, RIVAL_SAMPLES);
                if (score !== undefined && score > nearest) {
                    nearest = score;
                    doubtful.set(row.sample.id, rival.owner);
                }
            }
        }
    }

    return doubtful;
}
