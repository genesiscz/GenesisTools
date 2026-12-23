import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { MeetingEvidence } from "@genesiscz/utils/meetings/sources";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { CallTimeline } from "../call-timeline";
import { byTime, validUntil } from "../evidence-sources";
import { OpenedMeeting } from "../opened-meeting";
import { MEETING_PLATFORMS } from "../platforms";
import { dateBound } from "../search";
import type { LineClock } from "../sound-clock";
import { type LinkedSource, linkedSources, sourceRefOf } from "../sources";
import { CALL_RUNS_FILE, CALL_SHAPE_FILE, readCallRuns, readCallShape } from "./call-shape";
import { readOwnChannels } from "./channels";
import { hasOwnRecording } from "./files";
import { checkMarks, type HeardSecond, loudSeconds, type MarkedSecond, type MarksCheckInput } from "./marks-check";
import {
    MARKS_VERDICTS,
    type MarksCheck,
    type MarksCheckReport,
    type MarksVerdict,
    marksCheckSchema,
} from "./marks-check-schema";
import { CALL_READINGS_FILE, personNames, savedCallReadings } from "./readings";
import { recorderTracksOf } from "./recorder-tracks";

const { log } = logger.scoped("meetings-marks-check");

/** What the recording's own job saved after the recording ended. */
export const MARKS_CHECK_FILE = join("evidence", "call-marks.json");
const savedSchema = z.object({ version: z.literal(1), at: z.string(), check: marksCheckSchema });

/** Whether the reader of the call window left something, so there is more to say than "no call". */
export function hasCallReadings(folder: string): boolean {
    return [CALL_READINGS_FILE, CALL_RUNS_FILE].some((name) => existsSync(join(folder, name)));
}

function savedVerdict(folder: string): MarksCheck["saved"] {
    const path = join(folder, MARKS_CHECK_FILE);

    if (!existsSync(path)) {
        return undefined;
    }

    try {
        const { at, check } = savedSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
        return { at, verdict: check.verdict };
    } catch (error) {
        log.warn({ error, path }, "the saved check of the call marks cannot be read");
        return undefined;
    }
}

/** The whole wall seconds that a span of the lines covers. A second inside a hole of the source's recording is on no line. */
function wallSeconds(clock: LineClock, fromSec: number, toSec: number): number[] {
    const from = Math.floor(clock.msAt(fromSec) / 1000);
    const count = Math.max(0, Math.ceil(clock.msAt(toSec) / 1000) - from);
    return Array.from({ length: count }, (_, index) => from + index).filter((at) => clock.holds(at * 1000));
}

/** Our measured speech where it exists, because it leaves out noise and the echo of the call; else the loudness. */
function heardOf(folder: string, clock: LineClock, runs: MarksCheckInput["runs"]): MarksCheckInput["sound"] {
    const channels = readOwnChannels(folder, recorderTracksOf(folder, clock.zeroMs));

    if (channels?.coverage.length) {
        const seconds = new Map<number, HeardSecond>();
        const each = (
            fromSec: number,
            toSec: number,
            make: (known: HeardSecond | undefined) => HeardSecond | undefined
        ) => {
            for (const at of wallSeconds(clock, fromSec, toSec)) {
                const made = make(seconds.get(at));

                if (made) {
                    seconds.set(at, made);
                }
            }
        };

        for (const { fromSec, toSec } of channels.coverage) {
            each(fromSec, toSec, () => ({ call: false, mic: false }));
        }

        for (const { startSec, endSec, channel } of channels.segments) {
            each(startSec, endSec, (known) => known && { ...known, [channel === "mic" ? "mic" : "call"]: true });
        }

        return { kind: "speech", seconds };
    }

    const seconds = loudSeconds(runs);
    return seconds.size > 0 ? { kind: "loudness", seconds } : undefined;
}

function secondsOf(evidence: MeetingEvidence, clock: LineClock): Map<number, MarkedSecond> {
    const readings = byTime(evidence.speaking);
    const seconds = new Map<number, MarkedSecond>();

    for (const [index, reading] of readings.entries()) {
        const until = Math.min(validUntil(reading), readings[index + 1]?.tSec ?? Number.POSITIVE_INFINITY);
        const mark: MarkedSecond = {
            speaking: reading.speakingUnknown ? null : personNames(reading.speaking),
            muted: reading.muted ? personNames(reading.muted) : null,
        };
        const from = Math.floor(clock.msAt(reading.tSec) / 1000);
        // A reading holds until the next one, which has its own second.
        const to = Math.max(from + 1, Math.floor(clock.msAt(until) / 1000));

        for (let at = from; at < to; at += 1) {
            if (at === from || clock.holds(at * 1000)) {
                seconds.set(at, mark);
            }
        }
    }

    return seconds;
}

/** The marks of every other source, by wall time. A source that cannot be read is no reason to give no answer. */
async function otherMarks({ store, record, config, linked }: MarksCheckOptions): Promise<MarksCheckInput["others"]> {
    try {
        // A check writes nothing, also not the record's copy of a source that answers now.
        const sources =
            linked ?? (sourceRefOf(record) ? await linkedSources(record, store, { saveCopy: false }) : undefined);
        const opened = OpenedMeeting.of(store, record, sources, config);
        const parts = (await opened.evidenceParts()).filter(
            ({ linked, evidence }) => linked.source.id !== "recorder" && evidence?.speaking.length
        );

        if (parts.length === 0) {
            return [];
        }

        const { lines } = opened.hasLines ? await opened.timeline() : CallTimeline.stored(opened.record, opened.store);
        return parts.map(({ linked: { source }, evidence }) => ({
            source: source.id,
            label: source.label,
            seconds: secondsOf(evidence!, lines),
        }));
    } catch (error) {
        log.warn({ error, meeting: record.id }, "the marks of the other sources cannot be read");
        return [];
    }
}

export interface MarksCheckOptions {
    store: MeetingStore;
    record: MeetingRecord;
    config: MeetingsConfig;
    /** Replaces the sources of the record (a test's fake ones), the owner of the lines first. */
    linked?: LinkedSource | readonly LinkedSource[];
}

/** The check of one recording from its saved files. It opens no window, measures no sound and writes nothing. */
export async function checkRecordingMarks(options: MarksCheckOptions): Promise<MarksCheck> {
    const { store, record } = options;
    const folder = store.folder(record.id);
    const wasRead = hasCallReadings(folder);
    const runs = wasRead ? readCallRuns(folder) : [];
    const readings = wasRead ? savedCallReadings(folder) : [];
    const platform = record.platform ?? readings[0]?.platform;
    const sound = readings.length > 0 ? heardOf(folder, CallTimeline.stored(record, store).lines, runs) : undefined;
    const selfName = record.participants.find((person) => person.self)?.name;
    const shape = readings.length > 0 || runs.length > 0 ? readCallShape(folder) : undefined;
    const trees = shape?.runs.flatMap((run) => run.trees) ?? [];
    const saved = savedVerdict(folder);
    const checked = checkMarks({
        readings,
        runs,
        ...(sound ? { sound } : {}),
        ...(selfName ? { selfName } : {}),
        ...(platform ? { platform: { id: platform, label: MEETING_PLATFORMS[platform].label } } : {}),
        // Another source costs a tenth of a second for each meeting, and without our marks there is nothing to compare.
        others: readings.length > 0 ? await otherMarks(options) : [],
    });
    return {
        meeting: record.id,
        start: record.start,
        ...checked,
        ...(platform ? { platform } : {}),
        ...(trees.length > 0
            ? {
                  shape: {
                      path: join(folder, CALL_SHAPE_FILE),
                      trees: trees.length,
                      moments: trees.map((tree) => tree.moment),
                  },
              }
            : {}),
        ...(saved ? { saved } : {}),
    };
}

/**
 * After a recording, by its own job: the check is saved beside the recording, so the state at its end stays known when a
 * later version of the check, or a second source, says something else. It never fails the job.
 */
export async function saveMarksCheck(
    options: Omit<MarksCheckOptions, "record"> & { meeting: string; now?: number }
): Promise<MarksCheck | undefined> {
    const { store, meeting, now = Date.now() } = options;

    try {
        const record = store.read(meeting);

        if (!record || !hasCallReadings(store.folder(meeting))) {
            return undefined;
        }

        const { saved: _, ...check } = await checkRecordingMarks({ ...options, record });
        const path = join(store.folder(meeting), MARKS_CHECK_FILE);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const document: z.infer<typeof savedSchema> = { version: 1, at: new Date(now).toISOString(), check };
        atomicWriteFileSync(path, `${SafeJSON.stringify(document)}\n`, { mode: 0o600 });
        const { verdict, problems, failures, reader, shape } = check;
        log[verdict === "works" || verdict === "no-call" ? "info" : "warn"](
            { meeting, verdict, problems: problems.map((one) => one.code), failures, reader, trees: shape?.trees ?? 0 },
            "the marks of the call window were checked"
        );
        return check;
    } catch (error) {
        log.warn({ error, meeting }, "the marks of the call window could not be checked");
        return undefined;
    }
}

const VERDICT_WORDS: Record<MarksVerdict, (count: number) => string> = {
    works: (count) => `${count} ${count === 1 ? "works" : "work"}`,
    gaps: (count) => `${count} with gaps`,
    silent: (count) => `${count} without any mark`,
    unread: (count) => `${count} not read`,
    "no-call": (count) => `${count} without a call`,
};

function summaryOf(checks: readonly MarksCheck[]): MarksCheckReport["summary"] {
    const verdicts: Record<MarksVerdict, number> = { works: 0, gaps: 0, silent: 0, unread: 0, "no-call": 0 };
    const apps = new Map<string, number>();
    const failed = new Map<string, { reason: string; times: number; sec: number }>();

    for (const { platform, app, numbers, verdict } of checks) {
        verdicts[verdict] += 1;
        const name = app ?? (platform && MEETING_PLATFORMS[platform].label);

        if (name) {
            apps.set(name, (apps.get(name) ?? 0) + 1);
        }

        for (const { reason, times, sec } of numbers?.failedReads ?? []) {
            const known = failed.get(reason) ?? { reason, times: 0, sec: 0 };
            failed.set(reason, { reason, times: known.times + times, sec: known.sec + sec });
        }
    }

    const counted = MARKS_VERDICTS.filter((verdict) => verdicts[verdict] > 0).map((verdict) =>
        VERDICT_WORDS[verdict](verdicts[verdict])
    );
    return {
        recordings: checks.length,
        verdicts,
        apps: [...apps].map(([name, recordings]) => ({ name, recordings })).sort((a, b) => b.recordings - a.recordings),
        failedReads: [...failed.values()].sort((a, b) => b.sec - a.sec),
        shapes: checks.flatMap(({ shape }) => (shape ? [shape.path] : [])),
        text:
            checks.length === 0
                ? "No recording of ours in this time."
                : `${checks.length} ${checks.length === 1 ? "recording" : "recordings"}: ${counted.join(", ")}.`,
    };
}

/** `meetings sources check` for every door: one meeting, or every recording of ours since a day. It writes nothing. */
export async function marksCheckReport(options: {
    store: MeetingStore;
    config: MeetingsConfig;
    record?: MeetingRecord;
    since?: string;
    /** Tests pass fakes, so no reading touches a real source. */
    linkedOf?: (record: MeetingRecord) => LinkedSource | readonly LinkedSource[] | undefined;
}): Promise<MarksCheckReport> {
    const { store, config, record } = options;

    if (record && options.since) {
        throw new Error("Name a meeting or a first date, not both.");
    }

    const since = dateBound("since", options.since);
    const records = record
        ? [record]
        : store
              .listBounded({ since })
              .records.filter(
                  (one) =>
                      (!since || Date.parse(one.start) >= since.getTime()) &&
                      (one.recording !== undefined || hasOwnRecording(store.folder(one.id)))
              )
              .sort((a, b) => b.start.localeCompare(a.start));
    const checks: MarksCheck[] = [];

    for (const one of records) {
        const linked = options.linkedOf?.(one);
        checks.push(await checkRecordingMarks({ store, record: one, config, ...(linked ? { linked } : {}) }));
    }

    return { ...(since ? { since: since.toISOString() } : {}), summary: summaryOf(checks), checks };
}
