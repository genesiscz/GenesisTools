import { faceEvidence } from "./face-evidence";
import { type Move, movementOf } from "./movement";
import { clamp, highestIn, round } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

const WINDOW_SEC = 1.6;
const STEP_SEC = 0.4;
/** A laugh shakes the shoulders four to six times a second; leaning and nodding are slower. */
const SHAKE_HZ = { from: 3, to: 7 };
const LOWEST_HZ = 0.7;
/** With fewer readings a second a slow sway looks like a shake: each frequency needs two readings a period. */
const LEAST_RATE = 2 * SHAKE_HZ.to;
const OPEN_SHARE = 0.55;
/** Less movement than this is the noise of the camera, in thousandths of the height of his window. */
const LEAST_SWING = 0.8;
const LAUGHS = 0.4;
const SMILES = 1.5;

/** The share of the up and down of a window that lies in the speed of a laugh, and how large it is. */
export function shakeOf(moves: readonly Move[]): { share: number; swing: number } {
    const mean = moves.reduce((sum, move) => sum + move.bob, 0) / Math.max(1, moves.length);
    const at0 = moves[0]?.atSec ?? 0;
    let inside = 0;
    let all = 0;

    for (let hz = LOWEST_HZ; hz <= SHAKE_HZ.to + 0.01; hz += 1 / (2 * WINDOW_SEC)) {
        let real = 0;
        let imaginary = 0;

        for (const { atSec, bob } of moves) {
            const turn = 2 * Math.PI * hz * (atSec - at0);
            real += (bob - mean) * Math.cos(turn);
            imaginary += (bob - mean) * Math.sin(turn);
        }

        const power = real * real + imaginary * imaginary;
        all += power;
        inside += hz >= SHAKE_HZ.from ? power : 0;
    }

    const swing = Math.sqrt(moves.reduce((sum, move) => sum + (move.bob - mean) ** 2, 0) / Math.max(1, moves.length));
    return { share: all > 0 ? inside / all : 0, swing };
}

/** The usual distance of the readings, so a frame that was lost does not count against a fast look. */
function isFastEnough(moves: readonly Move[]): boolean {
    const gaps = moves.slice(1).map((move, i) => move.atSec - moves[i].atSec);
    gaps.sort((a, b) => a - b);
    return gaps.length > 0 && gaps[Math.floor(gaps.length / 2)] <= 1 / LEAST_RATE;
}

/** His shoulders shake from a laugh, also from one without a sound. */
export class ShoulderShakeSignal extends ClipSignal {
    readonly id = "shoulder-shake";
    readonly title = "Shoulders shake";
    readonly group = "body";
    readonly reason = "laugh";
    readonly needs = ["webcam"] as const;
    override readonly weight = 7;
    readonly words = {
        noun: "shake of the shoulders",
        phrase: "his shoulders shake",
        none: "his shoulders never shake",
    };

    measure({ picture, tracks }: SignalInput): SignalSpan[] {
        if (!picture) {
            return [];
        }

        const found: SignalSpan[] = [];

        for (const look of movementOf(picture).looks) {
            const end = look[look.length - 1].atSec;

            for (let from = look[0].atSec; from + WINDOW_SEC <= end; from += STEP_SEC) {
                const moves = look.filter((move) => move.atSec >= from && move.atSec < from + WINDOW_SEC);
                const { share, swing } = shakeOf(moves);

                if (!isFastEnough(moves) || share < OPEN_SHARE || swing < LEAST_SWING) {
                    continue;
                }

                const score = round(clamp(0.6 * clamp((share - 0.4) / 0.5) + 0.4 * clamp(swing / 4)));
                const last = found.at(-1);

                if (last && from - last.toSec <= STEP_SEC) {
                    last.toSec = from + WINDOW_SEC;

                    if (score > last.score) {
                        Object.assign(last, { score, peakSec: from + WINDOW_SEC / 2 });
                    }
                } else {
                    found.push({
                        fromSec: from,
                        toSec: from + WINDOW_SEC,
                        peakSec: from + WINDOW_SEC / 2,
                        score,
                        sure: 0.6,
                        say: "he laughs with his whole body",
                    });
                }
            }
        }

        // A nod and a chair shake too. It is a laugh when his face or the sound says so.
        const heard = tracks?.column("laughter");
        return found.filter(({ fromSec, toSec }) => {
            const laughs = heard && tracks ? (highestIn(heard, tracks.step(fromSec), tracks.step(toSec)) ?? 0) : 0;
            return laughs >= LAUGHS || (faceEvidence({ picture, fromSec, toSec }).smile ?? 0) >= SMILES;
        });
    }
}
