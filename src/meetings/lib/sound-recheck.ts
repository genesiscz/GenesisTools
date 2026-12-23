import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { joinAliases, type MeetingRecord, type MeetingStore } from "@genesiscz/utils/meetings/record";
import { readVoiceLibrary } from "@genesiscz/utils/meetings/voice-library";
import { AUDIO_SOURCES } from "@genesiscz/utils/screen-recorder/control";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import { CallTimeline } from "./call-timeline";
import { OpenedMeeting } from "./opened-meeting";
import { measureSoundClock, readAudioRows, readSoundInputs, SAME_PLACE_SEC } from "./sound";
import {
    type ClockCorrections,
    hasClockStep,
    holeShift,
    LineClock,
    measuredCorrection,
    readSoundClock,
    SOUND_CLOCK_FILE,
    type SoundClock,
    saveSoundClock,
    soundClockSchema,
} from "./sound-clock";

const { log } = logger.scoped("meetings-sound-recheck");

export const soundRecheckSchema = z.object({
    /** Recordings of ours that were compared with the sound of their source. */
    checked: z.number(),
    /** Those whose tracks belong elsewhere: the source closed a hole that the saved clock does not know, or a track moves. */
    meetings: z.array(
        z.object({
            meeting: z.string(),
            before: soundClockSchema.optional(),
            clock: soundClockSchema,
            /** By how many seconds each track moves, before the first step. A track that stays is not in it. */
            moved: z.partialRecord(z.enum(AUDIO_SOURCES), z.number()),
        })
    ),
    skipped: z.array(z.object({ meeting: z.string(), reason: z.string() })),
    applied: z.boolean(),
    /** Where the replaced clocks are; absent when none was saved before. */
    backup: z.string().optional(),
});
export type SoundRecheck = z.infer<typeof soundRecheckSchema>;
type Found = SoundRecheck["meetings"][number];

/** The clock of each recording, before its first step: a joined meeting has several. */
function recordingClocks(clock: SoundClock | undefined): Array<Pick<SoundClock, "sources">> {
    return [clock ?? { sources: {} }, ...(clock?.later ?? []).filter((entry) => entry.lostFrom === undefined)];
}

function movedTracks(before: SoundClock | undefined, after: SoundClock): Found["moved"] {
    const was = recordingClocks(before);
    return Object.fromEntries(
        AUDIO_SOURCES.flatMap((source) => {
            const moves = recordingClocks(after).map(
                (now, index) =>
                    (measuredCorrection(now, source) ?? 0) -
                    (measuredCorrection(was[index] ?? { sources: {} }, source) ?? 0)
            );
            const by = moves.reduce((most, move) => (Math.abs(move) > Math.abs(most) ? move : most), 0);
            return Math.abs(by) > SAME_PLACE_SEC ? [[source, by]] : [];
        })
    );
}

/** What `now` did not measure clearly stays as `was` had it, moved by a hole that lies between the two. */
function keptIn(was: ClockCorrections, now: ClockCorrections, shiftSec = 0): ClockCorrections {
    const kept = { ...now };

    for (const source of AUDIO_SOURCES) {
        const old = was[source];

        if (old && old.clear > 0 && measuredCorrection({ sources: now }, source) === undefined) {
            kept[source] = { ...old, correctionSec: old.correctionSec + shiftSec };
        }
    }

    return kept;
}

/** A comparison that fails for a track, or for all of them, must not replace a correction that was measured. */
function keptCorrections(before: SoundClock | undefined, after: SoundClock): SoundClock {
    if (!before) {
        return after;
    }

    const sources = keptIn(before.sources, after.sources);
    let previous = sources;
    const later = after.later?.map((entry) => {
        const joined = before.later?.find((one) => one.lostFrom === undefined && one.from === entry.from);
        previous =
            entry.lostFrom === undefined
                ? keptIn(joined?.sources ?? {}, entry.sources)
                : keptIn(previous, entry.sources, holeShift({ sources: previous }, entry));
        return { ...entry, sources: previous };
    });
    return { ...after, sources, ...(later ? { later } : {}) };
}

/** Undefined for a meeting without tracks of ours, or whose clock has its steps already. */
async function recheckOne(
    store: MeetingStore,
    record: MeetingRecord
): Promise<{ reason: string } | (Omit<Found, "meeting"> & { reason?: undefined }) | undefined> {
    const folder = store.folder(record.id);
    const before = readSoundClock(folder);

    if (readAudioRows(folder).length === 0 || hasClockStep(before)) {
        return undefined;
    }

    const inputs = await readSoundInputs(OpenedMeeting.of(store, record));

    if (before?.later?.length && inputs.source && inputs.source.pieces?.length !== before.later.length + 1) {
        return { reason: "it is joined from several recordings, and not every one has its source's sound" };
    }

    const measured = await measureSoundClock(inputs);

    if (!measured) {
        return { reason: "its source keeps no sound to compare with" };
    }

    const clock = keptCorrections(before, measured.clock);
    return { ...(before ? { before } : {}), clock, moved: movedTracks(before, clock) };
}

/** Every voice sample that was ever cut from our own tracks of a meeting, also one that a correction took away. */
function ownTrackSamples(record: MeetingRecord): string[] {
    const { library } = readVoiceLibrary();
    const meetings = new Set([record.id, ...joinAliases(record).keys()]);
    const all = [
        ...library.samples,
        ...library.receipts.flatMap((one) => (one.kind === "correct" ? [...one.before, ...one.after] : [])),
    ];
    const own = all.filter((one) => meetings.has(one.meeting) && (one.track === "mic-raw" || one.track === "system"));
    return [...new Set(own.map(({ id }) => id))].sort();
}

/**
 * Saves the clock, and moves the platform's stays with it in the same change, so a failure leaves both old and a retry
 * does both. The stays were placed by the clock of that day, so a hole moves them; stays set by hand are seconds of
 * the lines.
 */
async function saveClockAndStays(store: MeetingStore, record: MeetingRecord, { before, clock }: Found): Promise<void> {
    const folder = store.folder(record.id);
    const path = join(folder, SOUND_CLOCK_FILE);
    let old: Buffer | undefined;
    // Both ways run under the record's lock. Another apply may have saved its clock since this run read it, and its
    // stays moved with that one: a second move cannot be taken back, so this run stops.
    const beside = {
        write: () => {
            if (!Bun.deepEquals(readSoundClock(folder), before)) {
                throw new Error("its saved clock changed while this run compared it; run the command again");
            }

            old = existsSync(path) ? readFileSync(path) : undefined;
            saveSoundClock(folder, clock);
        },
        undo: () => {
            if (old !== undefined) {
                atomicWriteFileSync(path, old);
            } else if (existsSync(path)) {
                unlinkSync(path);
            }
        },
    };

    if (hasClockStep(clock) && store.read(record.id)?.attendance) {
        const timeline = await CallTimeline.forRecord(record, store);
        const was = new LineClock(timeline.zeroMs, before);
        const now = new LineClock(timeline.zeroMs, clock);
        const secAt = (ms: number) => now.secAt(ms);
        const moved = (sec: number) => secAt(was.msAt(sec));
        const note = "the stays moved with the clock of the recording";

        if (await timeline.moveStays({ moved, secAt, note, beside })) {
            return;
        }
    }

    await store.withRecords({ ids: [record.id], fn: async () => beside.write() });
}

/**
 * Compares our tracks with the sound of the source again, in recordings whose clock was measured before the clock knew
 * steps, or before the comparison placed every track. Only a recording whose tracks belong elsewhere gets a new clock,
 * and only with `apply`; every other clock stays as it is.
 */
export async function recheckSoundClocks(options: {
    store: MeetingStore;
    records: readonly MeetingRecord[];
    apply?: boolean;
}): Promise<SoundRecheck> {
    const { store, records, apply } = options;
    const result: SoundRecheck = { checked: 0, meetings: [], skipped: [], applied: false };

    for (const record of records) {
        try {
            const found = await recheckOne(store, record);

            if (found?.reason !== undefined) {
                result.skipped.push({ meeting: record.id, reason: found.reason });
            } else if (found) {
                result.checked++;

                if (hasClockStep(found.clock) || Object.keys(found.moved).length > 0) {
                    result.meetings.push({ meeting: record.id, ...found });
                }
            }
        } catch (error) {
            log.warn({ error, meeting: record.id }, "the clock of a recording could not be checked");
            result.skipped.push({
                meeting: record.id,
                reason: error instanceof Error ? error.message : String(error),
            });
        }
    }

    if (!apply || result.meetings.length === 0) {
        return result;
    }

    const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
    const backup = genesisToolsDir("backups", "meetings", `${stamp}-sound-clock`);
    const byId = new Map(records.map((record) => [record.id, record]));

    for (const [done, found] of result.meetings.entries()) {
        const { meeting, before, clock } = found;
        const folder = store.folder(meeting);
        const saved = join(folder, SOUND_CLOCK_FILE);

        if (existsSync(saved)) {
            mkdirSync(join(backup, meeting), { recursive: true, mode: 0o700 });
            copyFileSync(saved, join(backup, meeting, basename(saved)));
        }

        const replaced = {
            samples: ownTrackSamples(byId.get(meeting)!),
            sources: before?.sources ?? {},
            ...(before?.later ? { later: before.later } : {}),
        };
        found.clock = { ...clock, earlier: [...(before?.earlier ?? []), replaced] };

        try {
            await saveClockAndStays(store, byId.get(meeting)!, found);
        } catch (error) {
            const already = result.meetings.slice(0, done).map((one) => one.meeting);
            const old = existsSync(backup) ? ` The old clocks: ${backup}` : "";
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(
                `The clock of ${meeting} could not be saved: ${message}. Already saved: ${already.join(", ") || "none"}.${old}`,
                { cause: error }
            );
        }

        log.info(
            { meeting, backup, moved: found.moved, later: clock.later },
            "the tracks of a recording have a new clock"
        );
    }

    return { ...result, applied: true, ...(existsSync(backup) ? { backup } : {}) };
}
