import { ExclusiveTurnSampler } from "./ExclusiveTurnSampler";
import type { OfferInput, SampleOffer, SamplingInterval, VoiceTurn } from "./VoiceSampler";

export interface StretchRule {
    /** The least share of the line's speech that its dominant voice group speaks alone. */
    readonly share: number;
    /** The shortest stretch, in seconds. */
    readonly minSec: number;
    /** The longest run of overlap, echo or silence that a stretch may hold between two pieces of its voice. */
    readonly bridgeSec: number;
}

export const STRETCH_RULE: StretchRule = Object.freeze({ share: 0.8, minSec: 1.5, bridgeSec: 0.3 });

function isSpeech(piece: SamplingInterval) {
    return piece.groups.length > 0 || piece.masks.includes("overlap");
}

/** The longest run of `group`'s clean pieces, joined across gaps of at most `bridge` samples that hold no other voice alone. */
function longestStretch(intervals: readonly SamplingInterval[], group: string, bridge: number): VoiceTurn | undefined {
    let best: VoiceTurn | undefined;
    let open: VoiceTurn | undefined;
    for (const piece of intervals) {
        const own = piece.reason === "clean" && piece.groups[0] === group;
        const otherAlone = piece.reason === "clean" && !own;
        if (own) {
            open =
                open && piece.fromSample - open.toSample <= bridge
                    ? { ...open, toSample: piece.toSample }
                    : { fromSample: piece.fromSample, toSample: piece.toSample, group };
            if (!best || open.toSample - open.fromSample > best.toSample - best.fromSample) {
                best = open;
            }
        } else if (otherAlone || (open && piece.toSample - open.toSample > bridge)) {
            open = undefined;
        }
    }

    return best;
}

/**
 * Windows as `exclusive-turn`. A line offers the longest stretch of its dominant voice group as its sample, so a
 * fraction of a second of a second voice, or a silent edge, no longer refuses the whole line.
 */
export class DominantStretchSampler extends ExclusiveTurnSampler {
    override readonly id = "dominant-stretch";

    constructor(readonly rule: StretchRule = STRETCH_RULE) {
        super();
    }

    override offer({ intervals, sampleRate }: OfferInput): SampleOffer {
        const alone = new Map<string, number>();
        let speech = 0;
        for (const piece of intervals) {
            const length = piece.toSample - piece.fromSample;
            if (isSpeech(piece)) {
                speech += length;
            }

            if (piece.reason === "clean") {
                const group = piece.groups[0]!;
                alone.set(group, (alone.get(group) ?? 0) + length);
            }
        }

        const [dominant] = [...alone].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
        if (!dominant) {
            return { refused: "not-single" };
        }

        if (dominant[1] < this.rule.share * speech) {
            return { refused: "shared" };
        }

        const stretch = longestStretch(intervals, dominant[0], this.rule.bridgeSec * sampleRate);
        if (!stretch || stretch.toSample - stretch.fromSample < this.rule.minSec * sampleRate) {
            return { refused: "short" };
        }

        return { window: stretch };
    }
}
