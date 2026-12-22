import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import { OpenedMeeting } from "./opened-meeting";
import {
    hasClockStep,
    measureSoundClock,
    readAudioRows,
    readSoundClock,
    readSoundInputs,
    SOUND_CLOCK_FILE,
    type SoundClock,
    saveSoundClock,
    soundClockSchema,
} from "./sound";

const { log } = logger.scoped("meetings-sound-recheck");

export const soundRecheckSchema = z.object({
    /** Recordings of ours that were compared with the sound of their source. */
    checked: z.number(),
    /** Those whose source closed a hole that the saved clock does not know. */
    meetings: z.array(z.object({ meeting: z.string(), before: soundClockSchema.optional(), clock: soundClockSchema })),
    skipped: z.array(z.object({ meeting: z.string(), reason: z.string() })),
    applied: z.boolean(),
    /** Where the replaced clocks are; absent when none was saved before. */
    backup: z.string().optional(),
});
export type SoundRecheck = z.infer<typeof soundRecheckSchema>;

/** Undefined for a meeting without tracks of ours, or whose clock has its steps already. */
async function recheckOne(
    store: MeetingStore,
    record: MeetingRecord
): Promise<{ reason: string } | { reason?: undefined; before?: SoundClock; clock: SoundClock } | undefined> {
    const folder = store.folder(record.id);
    const before = readSoundClock(folder);

    if (readAudioRows(folder).length === 0 || hasClockStep(before)) {
        return undefined;
    }

    if (before?.later?.length) {
        return { reason: "it is joined from several recordings, and each has a clock of its own" };
    }

    const measured = await measureSoundClock(await readSoundInputs(OpenedMeeting.of(store, record)));
    return measured
        ? { ...(before ? { before } : {}), clock: measured.clock }
        : { reason: "its source keeps no sound to compare with" };
}

/**
 * Looks for a hole that the source closed in recordings whose clock was measured before the clock knew steps. Only a
 * recording that has one gets a new clock, and only with `apply`; every other clock stays as it is.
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

                if (hasClockStep(found.clock)) {
                    const { before, clock } = found;
                    result.meetings.push({ meeting: record.id, ...(before ? { before } : {}), clock });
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

    for (const { meeting, clock } of result.meetings) {
        const folder = store.folder(meeting);
        const saved = join(folder, SOUND_CLOCK_FILE);

        if (existsSync(saved)) {
            mkdirSync(join(backup, meeting), { recursive: true, mode: 0o700 });
            copyFileSync(saved, join(backup, meeting, basename(saved)));
        }

        saveSoundClock(folder, clock);
        log.info({ meeting, backup, later: clock.later }, "the clock of a recording got its steps");
    }

    return { ...result, applied: true, ...(existsSync(backup) ? { backup } : {}) };
}
