import { type Channel, indexAt, type Subject, timeAt } from "./channel";
import type { Turn } from "./detector";
import { without } from "./spans";

export interface VoiceFace {
    speaker: string;
    face: Subject | null;
    /** How much better the best mouth moved with the sound at the right time than 1.5 s off; 0 when none was seen. */
    agreement: number;
    by: "measured" | "person";
}

/** A sound and a mouth 1.5 s apart have nothing to do with each other, so what agrees there too is no sign. */
const SHIFT_SEC = 1.5;
const LEAST_LEAD = 0.15;
const LEAST_FRAMES = 50;

function correlation(pairs: ReadonlyArray<readonly [number, number]>): number {
    const meanA = pairs.reduce((sum, [a]) => sum + a, 0) / pairs.length;
    const meanB = pairs.reduce((sum, [, b]) => sum + b, 0) / pairs.length;
    let both = 0;
    let squaresA = 0;
    let squaresB = 0;

    for (const [a, b] of pairs) {
        both += (a - meanA) * (b - meanB);
        squaresA += (a - meanA) ** 2;
        squaresB += (b - meanB) ** 2;
    }

    return squaresA > 0 && squaresB > 0 ? both / Math.sqrt(squaresA * squaresB) : 0;
}

/** Null when too little of this mouth was seen while the voice spoke. */
function agreementOf(mouth: Channel, level: Channel, spans: ReturnType<typeof without>): number | null {
    const now: [number, number][] = [];
    const off: [number, number][] = [];

    for (const span of spans) {
        for (let i = indexAt(mouth.clock, span.fromSec); i < indexAt(mouth.clock, span.toSec); i++) {
            const at = timeAt(mouth.clock, i);
            const open = mouth.values[i];
            const here = level.values[indexAt(level.clock, at)];
            const there = level.values[indexAt(level.clock, at - SHIFT_SEC)];
            const isRepeat = mouth.clock.kind === "frames" && mouth.clock.isRepeat[i] === 1;

            if (isRepeat || Number.isNaN(open) || at < SHIFT_SEC) {
                continue;
            }

            if (!Number.isNaN(here) && !Number.isNaN(there) && here !== undefined && there !== undefined) {
                now.push([open, here]);
                off.push([open, there]);
            }
        }
    }

    return now.length < LEAST_FRAMES ? null : correlation(now) - correlation(off);
}

/** Which face each voice belongs to. A face is named only when it leads over the next one and over nothing. */
export function facesOfVoices(mouths: readonly Channel[], level: Channel, turns: readonly Turn[]): VoiceFace[] {
    return [...new Set(turns.map(({ speaker }) => speaker))].map((speaker) => {
        const alone = without(
            turns.filter((turn) => turn.speaker === speaker),
            turns.filter((turn) => turn.speaker !== speaker)
        );
        const [best, second] = mouths
            .flatMap((mouth) => {
                const agreement = agreementOf(mouth, level, alone);
                return agreement === null ? [] : [{ face: mouth.of, agreement }];
            })
            .sort((a, b) => b.agreement - a.agreement);
        const leads = best && best.agreement - Math.max(0, second?.agreement ?? 0) >= LEAST_LEAD;
        return { speaker, face: leads ? best.face : null, agreement: best?.agreement ?? 0, by: "measured" };
    });
}
