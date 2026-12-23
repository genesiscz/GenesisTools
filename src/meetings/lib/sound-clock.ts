import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { AUDIO_SOURCES } from "@genesiscz/utils/screen-recorder/control";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";

const { log } = logger.scoped("meetings-sound-clock");

/** The measured clock of the recorder tracks, beside the other derived evidence of the meeting. */
export const SOUND_CLOCK_FILE = join("evidence", "sound-clock.json");

/** Per recorder source, the shift from the stamp to the source's clock. */
const correctionsSchema = z.partialRecord(
    z.enum(AUDIO_SOURCES),
    z.object({
        /** Seconds to add to a piece's stamped second 0. */
        correctionSec: z.number(),
        /** Pieces measured, and how many of them had a clear peak. */
        pieces: z.number(),
        clear: z.number(),
    })
);
export type ClockCorrections = z.infer<typeof correctionsSchema>;

/**
 * A joined record's later recordings, each measured on its own before the join (`meetings join`): a recorder piece
 * whose second 0 is at or after `from` (wall time) takes the corrections of the last entry it reaches.
 *
 * With `lostFrom` the entry is a step inside one recording: the source stopped and went on, and its transcript
 * closes the hole. Our sound from `lostFrom` to `from` (wall times, also in the middle of a piece) has no place on
 * the transcript, and from `from` on the corrections of this entry hold.
 */
const laterSchema = z.array(
    z.object({ from: z.string(), lostFrom: z.string().optional(), sources: correctionsSchema })
);

export const soundClockSchema = z.object({
    version: z.literal(1),
    sources: correctionsSchema,
    later: laterSchema.optional(),
    /**
     * The clocks that `meetings audio clock --apply` replaced, oldest first (no sources: the stamps), each with the ids
     * of the voice samples that were cut with it. A sample names its seconds on the transcript, so only the clock that
     * cut it finds the sound that a person heard.
     */
    earlier: z
        .array(z.object({ samples: z.array(z.string()), sources: correctionsSchema, later: laterSchema.optional() }))
        .optional(),
});
export type SoundClock = z.infer<typeof soundClockSchema>;

export function readSoundClock(folder: string): SoundClock | undefined {
    const path = join(folder, SOUND_CLOCK_FILE);

    if (!existsSync(path)) {
        return undefined;
    }

    try {
        const parsed = soundClockSchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
        return parsed.success ? parsed.data : undefined;
    } catch (err) {
        log.warn({ err, path }, "the measured sound clock could not be read; the stamps are used");
        return undefined;
    }
}

export function saveSoundClock(folder: string, clock: SoundClock): void {
    const path = join(folder, SOUND_CLOCK_FILE);
    mkdirSync(dirname(path), { recursive: true });
    // Replaced in one step: a reader of a half written file would place everything by the stamps.
    atomicWriteFileSync(path, `${SafeJSON.stringify(clock, null, 2)}\n`);
}

/** Whether the source closed a hole inside one recording (`SoundClock.later` with `lostFrom`). */
export function hasClockStep(clock: SoundClock | undefined): boolean {
    return clock?.later?.some((entry) => entry.lostFrom !== undefined) ?? false;
}

/** Whether something was placed with another clock before: a hole that was found later, or a track that moved. */
export function clockMovedLines(clock: SoundClock | undefined): boolean {
    return hasClockStep(clock) || clock?.earlier !== undefined;
}

/** The clock that cut a voice sample: an earlier one when the tracks moved after the sample was taken. */
export function clockOfSample(clock: SoundClock | undefined, sample: string): SoundClock | undefined {
    const earlier = clock?.earlier?.find((one) => one.samples.includes(sample));
    return earlier
        ? { version: 1, sources: earlier.sources, ...(earlier.later ? { later: earlier.later } : {}) }
        : clock;
}

/** The correction of a track, undefined when nothing measured it. */
export function measuredCorrection(
    { sources }: { sources: ClockCorrections },
    source: keyof ClockCorrections
): number | undefined {
    const measured = sources[source];
    return measured && measured.clear > 0 ? measured.correctionSec : undefined;
}

/** From `fromMs` (wall time) on the lines are `shiftSec` away from the wall clock; nothing from `lostFromMs` is on them. */
interface Stretch {
    lostFromMs: number;
    fromMs: number;
    /** `fromMs` on the lines. */
    fromSec: number;
    shiftSec: number;
}

/**
 * How long the hole before `after` is, as a shift of the clock. Each track also has its own small delay of the sound,
 * which a picture or a reading of the call window has not, so the difference on one track counts.
 */
export function holeShift(before: { sources: ClockCorrections }, after: { sources: ClockCorrections }): number {
    const shifts = AUDIO_SOURCES.flatMap((source) => {
        const now = measuredCorrection(after, source);
        const was = measuredCorrection(before, source);
        return now === undefined ? [] : [{ known: was !== undefined, shift: now - (was ?? 0) }];
    });
    return (shifts.find(({ known }) => known) ?? shifts[0])?.shift ?? 0;
}

/**
 * The one place that turns a wall time of our recorder into a second of the transcript's lines, and back. Pictures of
 * the screen, reads of the call window, stays, captions: everything with a wall time goes through here, because the
 * source may have closed a hole in its recording (ADR 0120), and then one start is not enough.
 */
export class LineClock {
    private readonly stretches: Stretch[] = [];

    /** `zeroMs` is the wall time of transcript second 0. */
    constructor(
        readonly zeroMs: number,
        clock?: SoundClock
    ) {
        if (!clock || !hasClockStep(clock)) {
            return;
        }

        let recording: { sources: ClockCorrections } = clock;

        for (const entry of (clock.later ?? []).toSorted((a, b) => Date.parse(a.from) - Date.parse(b.from))) {
            // The next recording of a joined meeting is placed by its own start, whatever was lost before it.
            const joined = entry.lostFrom === undefined;
            const shiftSec = joined ? 0 : holeShift(recording, entry);
            const fromMs = Date.parse(entry.from);
            recording = joined ? entry : recording;
            this.stretches.push({
                lostFromMs: joined ? fromMs : Date.parse(entry.lostFrom!),
                fromMs,
                fromSec: (fromMs - zeroMs) / 1000 + shiftSec,
                shiftSec,
            });
        }
    }

    /** The clock of a meeting's folder, with the steps that its saved sound clock knows. */
    static of(folder: string, zeroMs: number): LineClock {
        return new LineClock(zeroMs, readSoundClock(folder));
    }

    get hasSteps(): boolean {
        return this.stretches.length > 0;
    }

    /**
     * The second of a wall time (ms); negative before second 0. A time inside a hole gets the seconds up to where the
     * lines go on, so the order of two times never turns around.
     */
    secAt(ms: number): number {
        const index = this.stretches.findLastIndex((stretch) => stretch.fromMs <= ms);
        const sec = (ms - this.zeroMs) / 1000 + (this.stretches[index]?.shiftSec ?? 0);
        const next = this.stretches[index + 1];
        return next ? Math.min(sec, next.fromSec) : sec;
    }

    /** The wall time (ms) of a second. */
    msAt(sec: number): number {
        const index = this.stretches.findLastIndex((stretch) => stretch.fromSec <= sec);
        const ms = this.zeroMs + (sec - (this.stretches[index]?.shiftSec ?? 0)) * 1000;
        const next = this.stretches[index + 1];
        return next ? Math.min(ms, next.fromMs) : ms;
    }

    /** False inside a hole: what happened then is on no line, so it says nothing about one. */
    holds(ms: number): boolean {
        return !this.stretches.some((stretch) => stretch.lostFromMs <= ms && ms < stretch.fromMs);
    }

    /** The wall time of the first hole that starts after `ms`; infinity when none follows. */
    holeAfter(ms: number): number {
        return Math.min(...this.stretches.map(({ lostFromMs }) => (lostFromMs > ms ? lostFromMs : Infinity)), Infinity);
    }

    /** What a span of wall time covers on the lines, without the part inside a hole. */
    placed(fromMs: number, toMs: number): Array<{ fromSec: number; toSec: number }> {
        const parts: Array<{ fromSec: number; toSec: number }> = [];
        let from = fromMs;

        for (const { lostFromMs, fromMs: resumesMs } of this.stretches) {
            if (resumesMs <= from || lostFromMs >= toMs) {
                continue;
            }

            if (lostFromMs > from) {
                parts.push({ fromSec: this.secAt(from), toSec: this.secAt(lostFromMs) });
            }

            from = resumesMs;
        }

        return from < toMs || from === fromMs
            ? [...parts, { fromSec: this.secAt(from), toSec: this.secAt(toMs) }]
            : parts;
    }
}
