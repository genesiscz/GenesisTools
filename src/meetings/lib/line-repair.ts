import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { logger } from "@genesiscz/utils/logger";
import {
    JOURNAL_FILE,
    MEETING_UNCHANGED,
    type MeetingRecord,
    type MeetingStore,
    type PreservedSourceAudio,
} from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { readVoiceLibrary } from "@genesiscz/utils/meetings/voice-library";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import type { LineShift } from "@genesiscz/utils/transcribe/line-places";
import { ANSWER_LOG_FILE } from "./answer-log";
import { probeAudio } from "./audio";
import { journalEntrySchema } from "./decision-actions";
import { heardVoicesFile } from "./engine/learning/whole-voices";
import { SOUND_CACHES } from "./join-sound";
import { LineMoves, NO_ITEMS_MOVED } from "./line-moves";
import type { LineRepair } from "./line-repair-schema";
import { cloneTree } from "./merge";
import { ndjsonText, readNdjson } from "./ndjson-lines";
import { localStamp } from "./shared";
import { recordSourceAudio, SOURCE_AUDIO_FOLDER } from "./source-audio";
import { hasLinesElsewhere, hasSourceCopy, readSourceCopy, saveSourceCopy } from "./source-copy";
import { inRecordFolder, meetingSource, recordingSource, type SourceRef, sourceRefOf } from "./sources";

const { log } = logger.scoped("meetings-line-repair");

/** Silence after the last line of a rebuilt file. */
const END_SEC = 5;

export type { LineRepair };

type Repaired = LineRepair["meetings"][number];

/** Writes `inPath` with the shifted channel at the time of the recording. Tests pass a fake; ffmpeg by default. */
export type PlacedSoundEncoder = (options: {
    inPath: string;
    outPath: string;
    /** The physical channel of each shift. */
    shifts: ReadonlyArray<{ channel: 0 | 1; cutSec: number; shiftSec: number }>;
    lengthSec: number;
    /** Ends an encoder that does not finish. */
    deadlineMs?: number;
}) => Promise<void>;

/** Two hours of sound take half a minute, so an encoder that runs this long has stopped. */
const ENCODE_DEADLINE_MS = 10 * 60_000;

/**
 * One channel cut where sound was lost, each part after a cut later by its shift, silence between. Stereo Opus. Each
 * part is an input of its own: one input for all of them makes ffmpeg hold the other channel until the shift is over,
 * and on two hours of sound that did not end.
 */
export const ffmpegPlacer: PlacedSoundEncoder = async (options) => {
    const { inPath, outPath, shifts, lengthSec, deadlineMs = ENCODE_DEADLINE_MS } = options;

    if (!Bun.which("ffmpeg")) {
        throw new Error("ffmpeg is not installed (brew install ffmpeg); the sound is put in its place with it.");
    }

    const inputs: string[] = [];
    const filters: string[] = [];

    for (const channel of [0, 1] as const) {
        const own = shifts.filter((one) => one.channel === channel).toSorted((a, b) => a.cutSec - b.cutSec);
        const names: string[] = [];

        for (const [index, { cutSec, shiftSec }] of [{ cutSec: 0, shiftSec: 0 }, ...own].entries()) {
            const input = inputs.filter((one) => one === "-i").length;
            const name = `${channel}${index}`;
            const end = own[index]?.cutSec;
            const silenceSec = shiftSec - (own[index - 2]?.shiftSec ?? 0);
            inputs.push(
                "-ss",
                String(cutSec),
                ...(end === undefined ? [] : ["-t", String(end - cutSec)]),
                "-i",
                inPath
            );

            if (silenceSec > 0) {
                filters.push(`anullsrc=sample_rate=48000:channel_layout=mono:d=${silenceSec}[s${name}]`);
                names.push(`[s${name}]`);
            }

            filters.push(
                `[${input}:a]aformat=sample_rates=48000:channel_layouts=stereo,pan=mono|c0=c${channel}[p${name}]`
            );
            names.push(`[p${name}]`);
        }

        filters.push(
            `${names.join("")}concat=n=${names.length}:v=0:a=1,apad=whole_dur=${lengthSec},atrim=end=${lengthSec}[o${channel}]`
        );
    }

    filters.push("[o0][o1]join=inputs=2:channel_layout=stereo[out]");
    const argv = ["ffmpeg", "-y", "-v", "error", "-nostats", ...inputs, "-filter_complex", filters.join(";")];
    const proc = Bun.spawn([...argv, "-map", "[out]", "-c:a", "libopus", "-b:a", "64k", outPath], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
    });
    let expired = false;
    const deadline = setTimeout(() => {
        expired = true;
        proc.kill("SIGKILL");
    }, deadlineMs);
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]).finally(() =>
        clearTimeout(deadline)
    );

    if (expired) {
        throw new Error(`ffmpeg did not put the sound in its place within ${deadlineMs / 1000} s, so it was stopped.`);
    }

    if (code !== 0) {
        throw new Error(`ffmpeg could not put the sound in its place (exit ${code}): ${stderr.trim().slice(0, 400)}`);
    }
};

/** Writes the placed file into the record's own folder, under its hash. The first one stays, so nothing is lost. */
async function placedSound(options: {
    /** The record's `source-audio`. The first file can lie elsewhere: a copied store still names the original's. */
    folder: string;
    audio: PreservedSourceAudio;
    shifts: readonly LineShift[];
    micChannel: 0 | 1;
    endSec: number;
    /** The length of the file. */
    durationSec: number;
    encode: PlacedSoundEncoder;
    now: Date;
}): Promise<PreservedSourceAudio> {
    const { folder, audio, shifts, micChannel, endSec, durationSec, encode, now } = options;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const pending = join(folder, `.placed-${randomUUID()}.ogg`);

    try {
        await encode({
            inPath: audio.path,
            outPath: pending,
            shifts: shifts.map(({ channel, fromSec, shiftSec }) => ({
                channel: channel === "mic" ? micChannel : micChannel === 0 ? 1 : 0,
                // A line's time is a whole second, so its first word can stand a little before it.
                cutSec: Math.max(0, fromSec - 1),
                shiftSec,
            })),
            lengthSec: Math.max(durationSec, endSec),
        });
        const sha256 = await sha256FileAsync(pending);
        const path = join(folder, `${sha256}.ogg`);
        renameSync(pending, path);
        chmodSync(path, 0o600);
        return {
            sourceMeetingId: audio.sourceMeetingId,
            path,
            sha256,
            bytes: statSync(path).size,
            savedAt: now.toISOString(),
            placed: { fromSha256: audio.sha256, shifts: [...shifts] },
        };
    } finally {
        if (existsSync(pending)) {
            unlinkSync(pending);
        }
    }
}

interface Found {
    ref: SourceRef;
    fresh: SourceMeeting;
    shifts: LineShift[];
    /** The record's copy that still has the old times. */
    saved?: SourceMeeting;
    audio?: PreservedSourceAudio;
}

/** Undefined for a meeting without this fault, or repaired already. */
async function findOne(store: MeetingStore, record: MeetingRecord): Promise<Found | { reason: string } | undefined> {
    if (record.join) {
        const parts = await Promise.all(
            record.join.parts.map(async (part) => {
                const source = await recordingSource(store, part, record.id);
                return (await source.load(part.sourceMeetingId, { remote: false })).heldLineShifts;
            })
        );
        return parts.some(Boolean)
            ? {
                  reason: "it was joined from recordings with lines at a wrong time, and this repairs one recording only",
              }
            : undefined;
    }

    const ref = sourceRefOf(record);

    if (!ref || inRecordFolder(ref.sourceId)) {
        return undefined;
    }

    const kept = recordSourceAudio(record);
    const audio = kept && !kept.placed ? kept : undefined;

    // A record without its own copy has nothing at the old times: its first read already gives the lines their place.
    if (!audio && !hasSourceCopy(store.folder(record.id), ref)) {
        return undefined;
    }

    const source = await meetingSource(ref.sourceId, store);
    const fresh = await source.load(ref.sourceMeetingId, { remote: false }).catch((error: unknown) => {
        log.debug({ error, meeting: record.id }, "the source cannot answer from this Mac");
        return undefined;
    });

    if (!fresh) {
        return { reason: `${source.label} does not have it on this Mac` };
    }

    const shifts = fresh.lineShifts;

    if (!shifts?.length) {
        return undefined;
    }

    const copy = readSourceCopy(store.folder(record.id), "meeting", ref)?.value;
    const saved = copy && !copy.lineShifts && hasLinesElsewhere(copy.transcript, fresh.transcript) ? copy : undefined;
    return saved || audio
        ? { ref, fresh, shifts, ...(saved ? { saved } : {}), ...(audio ? { audio } : {}) }
        : undefined;
}

/** What the lines take with them. Computed from the record under its lock, so a decision made meanwhile moves too. */
function plan(store: MeetingStore, record: MeetingRecord, { fresh, saved }: Found) {
    if (!saved) {
        return undefined;
    }

    const moves = new LineMoves(saved.transcript, fresh.transcript);
    const { items, counts, shifts } = moves.items(record.items);
    const { assignments: given } = record.speakers;
    const assignments = given && moves.assignments(given, counts);
    const journal = { ...NO_ITEMS_MOVED };
    const folder = store.folder(record.id);
    const entries = readNdjson(join(folder, JOURNAL_FILE)).map((entry, index) => {
        const next = moves.journalEntry(entry, journal);

        if (journalEntrySchema.safeParse(entry).success && !journalEntrySchema.safeParse(next).success) {
            throw new Error(`line ${index + 1} of its decision journal would not read after the move`);
        }

        return next;
    });
    const answers = readNdjson(join(folder, ANSWER_LOG_FILE)).map((event) => moves.answerEvent(event, shifts));
    return { items, assignments, counts, journal, entries, answers, repeated: moves.repeated };
}

function oldSamples(record: MeetingRecord, shifts: readonly LineShift[]): number {
    const tracks = { mic: "source-mic", system: "source-call" } as const;
    return readVoiceLibrary().library.samples.filter(
        (sample) =>
            sample.meeting === record.id &&
            shifts.some(({ channel, fromSec }) => tracks[channel] === sample.track && sample.fromSec >= fromSec)
    ).length;
}

/**
 * Moves a meeting's lines back to when they were said, together with everything that names them: the items, the decision
 * journal, the answers and the source's sound (ADR 0133). A dry run unless `apply`; a second run finds nothing.
 */
export async function repairLines(options: {
    store: MeetingStore;
    records: readonly MeetingRecord[];
    apply?: boolean;
    encode?: PlacedSoundEncoder;
    /** Reads the length of the source's file; ffprobe by default. */
    probe?: (path: string) => Promise<{ durationSec: number }>;
    now?: Date;
    backupRoot?: string;
}): Promise<LineRepair> {
    const { store, records, apply } = options;
    const result: LineRepair = { checked: 0, meetings: [], skipped: [], applied: false };

    for (const record of records) {
        try {
            const found = await findOne(store, record);

            if (found && "reason" in found) {
                result.skipped.push({ meeting: record.id, reason: found.reason });
                continue;
            }

            result.checked++;

            if (!found) {
                continue;
            }

            const planned = plan(store, record, found);
            const one: Repaired = {
                meeting: record.id,
                shifts: found.shifts,
                lines: planned !== undefined,
                repeated: planned?.repeated ?? 0,
                items: planned?.counts ?? { ...NO_ITEMS_MOVED },
                journal: planned?.journal ?? { ...NO_ITEMS_MOVED },
                sound: found.audio !== undefined,
                samples: found.audio ? oldSamples(record, found.shifts) : 0,
            };
            result.meetings.push(apply ? await applyOne({ ...options, record, found, one }) : one);
            result.applied ||= Boolean(apply);
        } catch (error) {
            log.warn({ error, meeting: record.id }, "the lines of a meeting could not be checked or moved");
            result.skipped.push({
                meeting: record.id,
                reason: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return result;
}

async function applyOne(options: {
    store: MeetingStore;
    record: MeetingRecord;
    found: Found;
    one: Repaired;
    encode?: PlacedSoundEncoder;
    probe?: (path: string) => Promise<{ durationSec: number }>;
    now?: Date;
    backupRoot?: string;
}): Promise<Repaired> {
    const { store, record, found, one, encode = ffmpegPlacer, now = new Date() } = options;
    const { ref, fresh, shifts } = found;
    const folder = store.folder(record.id);
    const root = options.backupRoot ?? genesisToolsDir("backups", "meetings");
    const backup = join(root, `${localStamp(now)}-lines-${record.id}`);

    if (existsSync(backup)) {
        throw new Error(`the backup folder ${backup} exists already; wait a minute and run it again`);
    }

    const { sourceLayout } = await meetingSource(ref.sourceId, store);
    const layout = record.evidence?.channels?.layout;
    const placed =
        found.audio &&
        (await placedSound({
            folder: join(folder, SOURCE_AUDIO_FOLDER),
            audio: found.audio,
            durationSec: (await (options.probe ?? probeAudio)(found.audio.path)).durationSec,
            shifts,
            micChannel: (layout === "unknown" ? undefined : (layout ?? sourceLayout)) === "right-mic" ? 1 : 0,
            endSec: Math.max(0, ...fresh.transcript.map(({ startSec }) => startSec ?? 0)) + END_SEC,
            encode,
            now,
        }));
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const done: Repaired = { ...one, backup };
    const caches = [...SOUND_CACHES.map((name) => join(folder, "evidence", name)), heardVoicesFile(store, record.id)];
    // Every file here is in the backup as it was, so a failed write of the record puts each one back.
    const touched = [
        ...(found.saved ? [join(folder, "source-copy", "meeting.json")] : []),
        ...(found.saved ? [JOURNAL_FILE, ANSWER_LOG_FILE].map((name) => join(folder, name)) : []),
        ...(placed ? caches : []),
    ];
    let logs: { entries: unknown[]; answers: unknown[] } | undefined;
    const saving = store.update(
        record.id,
        {
            command: "lines repair",
            change: `${shifts.map(({ channel, lines, shiftSec }) => `${lines} lines of the ${channel === "mic" ? "microphone" : "call"} moved ${shiftSec} s later`).join(", ")}; backup ${backup}`,
        },
        (current) => {
            const planned = plan(store, current, found);

            if (found.saved && !Bun.deepEquals(readSourceCopy(folder, "meeting", ref)?.value, found.saved)) {
                throw new Error("its saved lines changed while this run read them; run it again");
            }

            if (!planned && !placed) {
                return MEETING_UNCHANGED;
            }

            if (planned) {
                current.items = planned.items;

                if (planned.assignments) {
                    current.speakers.assignments = planned.assignments;
                }

                Object.assign(done, { items: planned.counts, journal: planned.journal });
                logs = planned;
            }

            if (placed) {
                current.audio = { sources: { ...current.audio?.sources, [ref.sourceId]: placed } };
                // Measured by comparing the two sides at one time, which was not one time.
                delete current.evidence?.channels?.callSilent;
            }

            cloneTree(folder, backup);
            return undefined;
        },
        {
            write: () => {
                if (found.saved) {
                    saveSourceCopy(folder, "meeting", ref, fresh);
                }

                for (const [name, rows] of [
                    [JOURNAL_FILE, logs?.entries],
                    [ANSWER_LOG_FILE, logs?.answers],
                ] as const) {
                    if (rows?.length) {
                        atomicWriteFileSync(join(folder, name), ndjsonText(rows));
                    }
                }

                for (const path of placed ? caches : []) {
                    if (existsSync(path)) {
                        unlinkSync(path);
                    }
                }
            },
            undo: () => {
                for (const path of touched) {
                    const old = join(backup, path.slice(folder.length + 1));

                    if (existsSync(old)) {
                        atomicWriteFileSync(path, readFileSync(old));
                    }
                }
            },
        }
    );

    try {
        await saving;
    } catch (error) {
        // No record names the new file.
        if (placed && existsSync(placed.path)) {
            unlinkSync(placed.path);
        }

        throw error;
    }

    log.info({ meeting: record.id, backup: basename(backup), items: done.items }, "the lines of a meeting moved");
    return done;
}

/** For a step that names lines: moves them first, or says why not and lets the step run on the old times. */
export async function repairLinesBefore(store: MeetingStore, record: MeetingRecord): Promise<void> {
    // A joined record answers from its own copy alone, and this repairs one recording only.
    if (record.join) {
        return;
    }

    const { meetings, skipped } = await repairLines({ store, records: [record], apply: true });

    if (skipped.length > 0) {
        log.info({ skipped }, "the lines keep their times");
    } else if (meetings.length > 0) {
        log.debug({ meetings }, "the lines moved before the finish");
    }
}
