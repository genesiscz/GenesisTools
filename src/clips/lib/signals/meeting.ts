import { clamp, round } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** Three kinds of senses that agree within this time are one moment. */
const TOGETHER_SEC = 4;
const LEAST = 0.35;
/** The signals by what they are read from: two from one sense are one opinion said twice. */
const SENSES = {
    voice: ["laugh", "shout", "scream", "loud"],
    face: ["smile", "hand-face"],
    body: ["arms-up", "shoulder-shake", "fall-back"],
    game: ["game-word", "picture-change", "sub-gift"],
} as const;
const LEAST_SENSES = 3;

interface Part extends SignalSpan {
    sense: string;
}

/** His voice, his face and his body say the same at once. */
export class MeetingSignal extends ClipSignal {
    readonly id = "meeting";
    readonly title = "Several signals at once";
    readonly group = "together";
    readonly reason = "shout";
    readonly needs = ["sound", "webcam"] as const;
    readonly words = {
        noun: "moment where several signals meet",
        phrase: "several signals meet",
        none: "no three signals meet",
    };
    override readonly after = Object.values(SENSES).flat();

    measure({ of }: SignalInput): SignalSpan[] {
        const parts = Object.entries(SENSES).flatMap(([sense, ids]) =>
            ids.flatMap((id) =>
                of(id)
                    .filter((span) => span.score >= LEAST)
                    .map((span): Part => ({ ...span, sense }))
            )
        );
        const found: SignalSpan[] = [];

        for (const lead of parts.sort((a, b) => b.score * b.sure - a.score * a.sure)) {
            const near = parts.filter((part) => Math.abs(part.peakSec - lead.peakSec) <= TOGETHER_SEC);
            const best = Object.keys(SENSES).flatMap((sense) => {
                const own = near.filter((part) => part.sense === sense).sort((a, b) => b.score - a.score);
                return own.slice(0, 1);
            });
            const isKnown = found.some((span) => Math.abs(span.peakSec - lead.peakSec) <= 2 * TOGETHER_SEC);

            if (best.length < LEAST_SENSES || isKnown) {
                continue;
            }

            const mean = best.reduce((sum, part) => sum + part.score * part.sure, 0) / best.length;
            // A stronger span of the same sense can stand in for the lead, and the peak is still the lead's.
            const spanned = [lead, ...best];
            found.push({
                fromSec: Math.min(...spanned.map((part) => part.fromSec)),
                toSec: Math.max(...spanned.map((part) => part.toSec)),
                peakSec: lead.peakSec,
                score: round(clamp(mean + 0.15 * (best.length - 2))),
                sure: round(Math.max(...best.map((part) => part.sure))),
                say: best
                    .sort((a, b) => b.score - a.score)
                    .slice(0, 3)
                    .map((part) => part.say)
                    .join("; "),
            });
        }

        return found;
    }
}
