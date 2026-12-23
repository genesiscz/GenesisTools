import { logger } from "@genesiscz/utils/logger";
import type { AttendanceTarget } from "@genesiscz/utils/meetings/platform";
import {
    type CompanionWrite,
    MEETING_UNCHANGED,
    type MeetingRecord,
    type MeetingStore,
} from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { type Presence, presenceSections } from "@genesiscz/utils/transcribe/speakers";
import { type LoadedPresence, loadPresence } from "./attendance";
import { personStays } from "./person-stays";
import { LineClock } from "./sound-clock";
import { type LinkedSource, linkedSource, sourceRefOf } from "./sources";

const { log } = logger.scoped("meetings-timeline");

/** Where transcript second 0 came from: the source's own clock, what the recorder stored from it, or the record. */
export type ClockOrigin = "source" | "recording" | "record";

export interface TranscriptClock {
    /** Wall time of transcript second 0. */
    startedAt: string;
    from: ClockOrigin;
    /** The source that gave it, for `source` and `recording`. */
    source?: string;
}

/**
 * The call on the transcript clock: second 0 (asked of the source, which owns its transcript's times), the stays from
 * a platform or a platform's export file, the user named once, and the stays and sections stored once. Every command
 * that maps a wall time to a transcript second, or a stay to a line, goes through here.
 */
export class CallTimeline {
    private linesOnce?: LineClock;

    private constructor(
        private readonly record: MeetingRecord,
        private readonly meetings: MeetingStore,
        readonly clock: TranscriptClock,
        private readonly end: string | undefined,
        private readonly sourceTitle?: string
    ) {}

    /** What the recorder stored of the source's clock, else the record's own start. */
    static storedClock(record: MeetingRecord): TranscriptClock {
        const kept = record.recording?.clock;
        return kept
            ? { startedAt: kept.startedAt, from: "recording", source: kept.source }
            : { startedAt: record.start, from: "record" };
    }

    /** The timeline on the stored clock, without asking the source. */
    static stored(record: MeetingRecord, store: MeetingStore): CallTimeline {
        return new CallTimeline(record, store, CallTimeline.storedClock(record), record.end);
    }

    /**
     * The source's clock: its `recordingClock`, else the start of its meeting. Falls back to the stored clock when the
     * source has no times or cannot be read.
     */
    static async ofSource(
        record: MeetingRecord,
        store: MeetingStore,
        linked: LinkedSource,
        meeting?: SourceMeeting
    ): Promise<CallTimeline> {
        const clock = await CallTimeline.sourceClock(linked);
        const startedAt = clock?.startedAt ?? meeting?.start;

        if (!startedAt) {
            return CallTimeline.stored(record, store);
        }

        return new CallTimeline(
            record,
            store,
            { startedAt, from: "source", source: linked.source.id },
            meeting?.end ?? record.end,
            meeting?.title
        );
    }

    /**
     * The record's timeline on its linked source's clock, else on the stored one. Never throws. The record's own copy
     * answers when the source cannot (a joined record reads no recording's source); it writes none.
     */
    static async forRecord(record: MeetingRecord, store: MeetingStore): Promise<CallTimeline> {
        if (!sourceRefOf(record)) {
            return CallTimeline.stored(record, store);
        }

        try {
            const linked = await linkedSource(record, store, { saveCopy: false });
            const meeting = await linked.source.load(linked.sourceMeetingId);
            return await CallTimeline.ofSource(record, store, linked, meeting);
        } catch (err) {
            log.warn({ err, meeting: record.id }, "source unavailable; the stored clock is used");
            return CallTimeline.stored(record, store);
        }
    }

    /** Transcript second 0 as the source tells it; undefined when it keeps no times or cannot be read now. */
    static async sourceClock(linked: LinkedSource): Promise<TranscriptClock | undefined> {
        try {
            const clock = await linked.source.recordingClock(linked.sourceMeetingId);
            return clock ? { startedAt: clock.startedAt, from: "source", source: linked.source.id } : undefined;
        } catch (err) {
            log.warn({ err, source: linked.source.id }, "recording clock unavailable");
            return undefined;
        }
    }

    /** Wall time of transcript second 0, in ms. */
    get zeroMs(): number {
        return Date.parse(this.clock.startedAt);
    }

    /** Every wall time of our recorder on the lines, also after a hole that the source closed. */
    get lines(): LineClock {
        this.linesOnce ??= LineClock.of(this.meetings.folder(this.record.id), this.zeroMs);
        return this.linesOnce;
    }

    /** The transcript second of a wall time (ms); negative before second 0. */
    secAt(ms: number): number {
        return this.lines.secAt(ms);
    }

    /** The wall time (ms) of a transcript second. */
    msAt(sec: number): number {
        return this.lines.msAt(sec);
    }

    /** The call a platform looks up: its title (some find the call by it) and its start on this clock. */
    target(): AttendanceTarget {
        return {
            title: this.record.calendar?.title ?? this.sourceTitle ?? this.record.title,
            start: this.clock.startedAt,
            ...(this.end ? { end: this.end } : {}),
        };
    }

    /** The user's own name: a platform may know them by email only, or as "self". */
    get selfName(): string | undefined {
        return this.record.participants.find((person) => person.self)?.name;
    }

    /** Stays with the user under their own name. */
    named(stays: Presence[]): Presence[] {
        const self = this.selfName;
        return self ? stays.map((stay) => (stay.self ? { ...stay, name: self } : stay)) : stays;
    }

    /** The stays the record keeps (already named), if any. */
    storedStays(): Presence[] | undefined {
        return this.record.attendance?.people;
    }

    /**
     * Stays from a platform id or a platform's export file, on this clock. A platform counts the seconds from the
     * start of the call, and it knows no hole in a recording.
     */
    async loadStays(spec: string, options: { id?: string; title?: string } = {}): Promise<LoadedPresence> {
        const { id, title } = options;
        const target = { ...this.target(), ...(title === undefined ? {} : { title }) };
        const loaded = await loadPresence(target, spec, this.record.platform, id === undefined ? undefined : { id });
        const placed = (sec: number) => this.secAt(this.zeroMs + sec * 1000);
        return this.lines.hasSteps
            ? {
                  ...loaded,
                  presence: loaded.presence.map((stay) => ({
                      ...stay,
                      fromSec: placed(stay.fromSec),
                      toSec: placed(stay.toSec),
                  })),
              }
            : loaded;
    }

    /** `loadStays` with the user under their own name. */
    async stays(spec: string, selection?: { id: string }): Promise<LoadedPresence> {
        const loaded = await this.loadStays(spec, selection);
        return { ...loaded, presence: this.named(loaded.presence) };
    }

    /**
     * Stores stays and the sections derived from them: the user under their own name, an open stay closed at the last
     * known time.
     */
    async store(store: MeetingStore, loaded: LoadedPresence, from: string): Promise<MeetingRecord> {
        const people = this.named(loaded.presence);
        const endSec = this.end ? this.secAt(Date.parse(this.end)) : undefined;
        if (people.some((stay) => !Number.isFinite(stay.toSec)) && (endSec === undefined || !Number.isFinite(endSec))) {
            throw new Error("Cannot store open attendance without a known meeting end.");
        }

        const stored = people.map((stay) => ({
            ...stay,
            toSec: Number.isFinite(stay.toSec) ? stay.toSec : Math.max(stay.fromSec, endSec!),
        }));
        const sections = presenceSections(stored);
        return store.update(
            this.record.id,
            { command: "attendance", change: `${stored.length} stays, ${sections.length} sections (${loaded.note})` },
            (next) => this.putStays(next, { from, people: stored }, endSec)
        );
    }

    /**
     * Moves the platform's stays that the record holds now, read and written under its lock, so stays that a person set
     * meanwhile stay as they are. False when there is nothing to move; `beside` is then not written either.
     */
    async moveStays(options: {
        moved: (sec: number) => number;
        secAt: (ms: number) => number;
        note: string;
        beside: CompanionWrite;
    }): Promise<boolean> {
        const { moved, secAt, note, beside } = options;
        const endSec = this.end ? secAt(Date.parse(this.end)) : undefined;
        let held = false;
        await this.meetings.update(
            this.record.id,
            { command: "attendance", change: note },
            (next) => {
                const attendance = next.attendance;

                if (!attendance || attendance.from === "user") {
                    return MEETING_UNCHANGED;
                }

                held = true;
                const people = attendance.people.map((stay) => ({
                    ...stay,
                    fromSec: moved(stay.fromSec),
                    toSec: moved(stay.toSec),
                }));
                this.putStays(next, { from: attendance.from, people }, endSec);
            },
            beside
        );
        return held;
    }

    private putStays(next: MeetingRecord, attendance: NonNullable<MeetingRecord["attendance"]>, endSec?: number): void {
        next.attendance = attendance;
        next.sections = presenceSections(attendance.people);
        const durationSec = endSec ?? Math.max(0, ...attendance.people.map((stay) => stay.toSec));
        const stays = new Map(personStays({ record: next, durationSec }).map((person) => [person.name, person.stays]));
        next.participants = next.participants.map((person) => ({
            ...person,
            stays: stays.get(person.name) ?? person.stays,
        }));
    }
}
