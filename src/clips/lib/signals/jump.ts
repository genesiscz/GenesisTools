import { movementOf, stirIn } from "./movement";
import { clamp, round } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

const BURST_SEC = 0.35;
const BEFORE_SEC = 1.2;
const OPEN_Z = 4;
const FULL_Z = 12;
/** One jump is not five. */
const APART_SEC = 2;

/** He moves all at once: a start, a jump out of the chair, a fist on the table. */
export class JumpSignal extends ClipSignal {
    readonly id = "jump";
    readonly title = "Sudden movements";
    readonly group = "body";
    readonly reason = "shout";
    readonly needs = ["webcam"] as const;
    readonly words = { noun: "sudden movement", phrase: "he jumps up or starts", none: "he makes no sudden movement" };
    override readonly offBecause = "two of its six strongest were a start; the others were small moves";

    measure({ picture }: SignalInput): SignalSpan[] {
        if (!picture) {
            return [];
        }

        const { looks, usual, spread } = movementOf(picture);
        const found: SignalSpan[] = [];

        for (const look of looks) {
            for (const { atSec } of look) {
                const now = stirIn(look, atSec, atSec + BURST_SEC);
                const before = stirIn(look, atSec - BEFORE_SEC, atSec);

                if (now === null || before === null) {
                    continue;
                }

                const z = (now - usual) / spread;
                const isSudden = z >= OPEN_Z && now >= 2.5 * Math.max(before, usual * 0.5);
                const last = found.at(-1);

                if (!isSudden) {
                    continue;
                }

                const score = round(clamp(z / FULL_Z));

                if (last && atSec - last.peakSec < APART_SEC) {
                    if (score > last.score) {
                        Object.assign(last, { peakSec: atSec, score });
                    }

                    last.toSec = atSec + BURST_SEC;
                } else {
                    found.push({
                        fromSec: atSec,
                        toSec: atSec + BURST_SEC,
                        peakSec: atSec,
                        score,
                        sure: 0.7,
                        say: "he moves all at once",
                    });
                }
            }
        }

        return found;
    }
}
