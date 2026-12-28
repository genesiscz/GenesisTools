import { clamp, round } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";
import { voiceUsual } from "./voice-usual";

const WINDOW_SEC = 10;
/** So many of the strangest moments of an hour are answered. */
const PER_HOUR = 6;
const APART_SEC = 60;

/** How little these ten seconds are like the rest of his day: level, brightness, pitch and pace together. */
export class UnusualSignal extends ClipSignal {
    readonly id = "unusual";
    readonly title = "Unusual for him today";
    readonly group = "together";
    readonly reason = "sound";
    readonly needs = ["sound"] as const;
    readonly words = {
        noun: "unusual moment",
        phrase: "he is not like himself today",
        none: "he is the same all the time",
    };

    measure({ tracks, durationSec }: SignalInput): SignalSpan[] {
        if (!tracks) {
            return [];
        }

        const usual = voiceUsual(tracks);
        const columns = [usual.loud, usual.bright, usual.pitch, usual.pace];
        const steps = Math.round(WINDOW_SEC / STEP_SEC);
        const windows: Array<{ from: number; far: number }> = [];

        for (let from = 0; from + steps <= tracks.length; from += Math.floor(steps / 2)) {
            const means = columns.map((column) => {
                const own = column.subarray(from, from + steps).filter((value) => !Number.isNaN(value));
                return own.length >= steps / 3 ? own.reduce((sum, value) => sum + value, 0) / own.length : null;
            });
            const known = means.filter((mean) => mean !== null);

            if (known.length >= 3) {
                windows.push({ from, far: Math.sqrt(known.reduce((sum, mean) => sum + mean ** 2, 0) / known.length) });
            }
        }

        const sorted = windows.map((window) => window.far).sort((a, b) => a - b);
        const middle = sorted[Math.floor(sorted.length / 2)] ?? 0;
        const high = sorted[Math.floor(sorted.length * 0.99)] ?? 1;
        const chosen: SignalSpan[] = [];

        for (const { from, far } of windows.sort((a, b) => b.far - a.far)) {
            const fromSec = from * STEP_SEC;

            if (chosen.some((span) => Math.abs(span.fromSec - fromSec) < APART_SEC)) {
                continue;
            }

            chosen.push({
                fromSec,
                toSec: fromSec + WINDOW_SEC,
                peakSec: fromSec + WINDOW_SEC / 2,
                score: round(clamp((0.8 * (far - middle)) / Math.max(0.1, high - middle))),
                sure: 0.5,
                say: "his voice is not like the rest of the day",
            });

            if (chosen.length >= Math.ceil((durationSec / 3600) * PER_HOUR)) {
                break;
            }
        }

        return chosen;
    }
}
