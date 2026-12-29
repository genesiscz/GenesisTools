import { joinSpans } from "../conditions/signal-adapters";
import { type Jump, ZoneNumberSignal } from "../signals/blocks/zone-number";
import { type ZoneText, ZoneTextSignal } from "../signals/blocks/zone-text";
import type { ClipSignal, ScreenZone, SignalInput, SignalSpan } from "../signals/types";
import type { GameEventData } from "./data";

/** How much a full score counts for a candidate; a laugh has 6. */
const WEIGHT = 6;

/** A stretch of a recording in which one game was played. */
export interface Stretch {
    fromSec: number;
    toSec: number;
}

/**
 * Only what happened while the game was on; all of it while nobody knows the category. Two rules that read one line
 * (the words are alike in two languages) are one event.
 */
function during(spans: SignalSpan[], stretches: readonly Stretch[] | null): SignalSpan[] {
    const inside = stretches
        ? spans.filter(({ peakSec }) => stretches.some(({ fromSec, toSec }) => peakSec >= fromSec && peakSec < toSec))
        : spans;
    return joinSpans(inside, 0);
}

interface EventInput {
    game: string;
    event: GameEventData;
    zone: ScreenZone;
    stretches: readonly Stretch[] | null;
}

export class GameTextEvent extends ZoneTextSignal {
    readonly id: string;
    readonly title: string;
    override readonly weight = WEIGHT;
    override readonly offBecause: string | null;
    readonly words: { noun: string; phrase: string; none: string };
    readonly zone: ScreenZone;
    readonly texts: readonly ZoneText[];
    private readonly stretches: readonly Stretch[] | null;

    constructor({ game, event, zone, stretches }: EventInput) {
        super();
        this.id = `${game}-${event.id}`;
        this.title = event.title;
        this.offBecause = event.off ?? null;
        this.words = { noun: event.noun, phrase: event.phrase, none: event.none };
        this.zone = zone;
        this.stretches = stretches;
        this.texts = Object.values(event.texts)
            .flat()
            .map((item) => ({
                text: typeof item === "string" ? item : new RegExp(item.pattern, "iu"),
                score: event.score,
                say: (line: string) => `the game writes "${line.trim()}": ${event.say}`,
            }));
    }

    override measure(input: SignalInput): SignalSpan[] {
        return during(super.measure(input), this.stretches);
    }
}

export class GameNumberEvent extends ZoneNumberSignal {
    readonly id: string;
    readonly title: string;
    override readonly weight = WEIGHT;
    override readonly offBecause: string | null;
    readonly words: { noun: string; phrase: string; none: string };
    readonly zone: ScreenZone;
    private readonly event: GameEventData;
    private readonly stretches: readonly Stretch[] | null;

    constructor({ game, event, zone, stretches }: EventInput) {
        super();
        this.id = `${game}-${event.id}`;
        this.title = event.title;
        this.offBecause = event.off ?? null;
        this.words = { noun: event.noun, phrase: event.phrase, none: event.none };
        this.zone = zone;
        this.event = event;
        this.stretches = stretches;
    }

    jump(before: number, after: number): Jump | null {
        const change = after - before;

        if (Math.abs(change) < (this.event.leastChange ?? 1)) {
            return null;
        }

        return { score: this.event.score, say: `${this.event.say}: ${before} to ${after}` };
    }

    override measure(input: SignalInput): SignalSpan[] {
        return during(super.measure(input), this.stretches);
    }
}

export function eventSignal(input: EventInput): ClipSignal {
    return input.event.reads === "number" ? new GameNumberEvent(input) : new GameTextEvent(input);
}
