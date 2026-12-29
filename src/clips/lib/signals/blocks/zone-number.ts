import type { ZoneReading } from "../picture-track";
import { ClipSignal, type ScreenZone, type SignalInput, type SignalNeed, type SignalSpan } from "../types";

export interface Jump {
    score: number;
    /** For the person: "his money goes from $46,809 to $1,209". */
    say: string;
}

export interface NumberReading {
    atSec: number;
    value: number;
}

/** The first number of a line: "$46,809" is 46809, "1.2k" is 1200, "5/2/7" is 5. */
export function firstNumber(line: string): number | null {
    const found =
        /(\d{1,3}(?:[ ,.\u00a0]\d{3})+(?:[.,]\d{1,2}(?!\d))?|\d+(?:[.,]\d{1,2})?)\s*([km])?(?![\p{L}\d])/iu.exec(line);

    if (!found) {
        return null;
    }

    // One or two digits behind the last comma or period are the cents; three of them are a group.
    const cents = /[.,](\d{1,2})$/.exec(found[1]);
    const whole = (cents ? found[1].slice(0, cents.index) : found[1]).replace(/\D/g, "");
    const value = Number(cents ? `${whole}.${cents[1]}` : whole);
    const times = found[2] ? (found[2].toLowerCase() === "k" ? 1000 : 1_000_000) : 1;
    return Number.isFinite(value) ? value * times : null;
}

/**
 * The readings that can be trusted. A digit is misread now and then, so a new value counts when the next reading of the
 * same place does not go back to the one before it.
 */
export function steadyReadings(readings: readonly NumberReading[]): NumberReading[] {
    const steady: NumberReading[] = [];

    for (const [i, reading] of readings.entries()) {
        const last = steady.at(-1);
        const next = readings[i + 1];

        if (!last || reading.value === last.value || (next && next.value !== last.value)) {
            steady.push(reading);
        }
    }

    return steady;
}

/** A number that stands in one place of the game and jumps: money, kills, lives, a score. */
export abstract class ZoneNumberSignal extends ClipSignal {
    override readonly group = "game" as const;
    override readonly reason = "game" as const;
    override readonly needs: readonly SignalNeed[] = ["picture"];
    abstract readonly zone: ScreenZone;

    override get zones(): readonly ScreenZone[] {
        return [this.zone];
    }

    /** The number in what was read there, or null when it is none. */
    parse(lines: readonly string[]): number | null {
        return lines.map(firstNumber).find((value) => value !== null) ?? null;
    }

    /** What a change means, or null for one that says nothing (a wage that grows by a few coins). */
    abstract jump(before: number, after: number): Jump | null;

    measure({ picture }: SignalInput): SignalSpan[] {
        const readings = (picture?.zone(this.zone.id) ?? []).flatMap(({ atSec, lines }: ZoneReading) => {
            const value = this.parse(lines);
            return value === null ? [] : [{ atSec, value }];
        });
        const steady = steadyReadings(readings);
        return steady.flatMap((reading, i) => {
            const before = steady[i - 1];
            const jump = before && before.value !== reading.value ? this.jump(before.value, reading.value) : null;
            return jump
                ? [
                      {
                          // It happened somewhere between the two readings.
                          fromSec: Math.max(before.atSec, reading.atSec - 10),
                          toSec: reading.atSec,
                          peakSec: reading.atSec,
                          score: jump.score,
                          sure: 0.8,
                          say: jump.say,
                      },
                  ]
                : [];
        });
    }
}
