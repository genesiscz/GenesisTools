import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { readJsonlRows } from "@genesiscz/utils/jsonl";
import { logger } from "@genesiscz/utils/logger";
import { type CallReading, callReadingSchema } from "@genesiscz/utils/meetings/call-reading";
import { isRosterControl } from "@genesiscz/utils/meetings/people";
import type { MeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import type { SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";

const { log } = logger.scoped("meetings-call-readings");

export const CALL_READINGS_FILE = "call-readings.jsonl";
/** An unchanged reading is written again this often, so a silent file means a reader that is gone. */
export const LIFE_SIGN_MS = 60_000;
/** A row followed by a longer gap than this had no reader behind it: the Mac slept, or the recorder died. */
const LONGEST_GAP_MS = LIFE_SIGN_MS * 1.25;
/** How long a row still holds when nothing followed it. */
const LONE_ROW_MS = 2_000;

/** A stretch of the recording, in seconds on the transcript clock. */
export interface EvidenceSpan {
    fromSec: number;
    toSec: number;
}

export interface OwnReadings {
    speaking: SpeakingObservation[];
    /** Where the speakers were read. Outside it nothing is known. */
    coverage: EvidenceSpan[];
    platform?: MeetingPlatformId;
    people: string[];
}

export function appendCallReading(folder: string, reading: CallReading): void {
    mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, CALL_READINGS_FILE), `${SafeJSON.stringify(reading)}\n`, { mode: 0o600 });
}

function savedRows(folder: string): CallReading[] {
    const { rows, skipped } = readJsonlRows<unknown>(join(folder, CALL_READINGS_FILE));
    const readings = rows.flatMap((row) => {
        const parsed = callReadingSchema.safeParse(row);
        return parsed.success ? [parsed.data] : [];
    });
    const damaged = skipped + rows.length - readings.length;

    if (damaged > 0) {
        log.warn({ folder, damaged }, "skipped damaged call readings");
    }

    return readings.sort((a, b) => a.at - b.at);
}

/**
 * "Nobody speaks" is only believed from a reader that knows the speaker's mark. Without one mark in the whole recording,
 * and before each `no-marker` row back to the last mark, the app draws a mark this reader does not know, and every
 * empty list there means "not read".
 */
function withoutUnprovenSilence(rows: readonly CallReading[]): CallReading[] {
    const checked = [...rows];
    const forget = (index: number) => {
        checked[index] = { ...checked[index]!, speaking: null, reason: "no-marker" };
    };
    const markSeen = rows.some((row) => row.speaking?.length);

    for (const [index, row] of rows.entries()) {
        if (!markSeen && row.speaking) {
            forget(index);
        }

        if (row.reason !== "no-marker") {
            continue;
        }

        for (let back = index - 1; rows[back]?.speaking?.length === 0; back -= 1) {
            forget(back);
        }
    }

    return checked;
}

const roundSec = (ms: number) => Math.round(ms) / 1000;
const personNames = (names: readonly string[]) =>
    names.map((name) => name.normalize("NFC").trim()).filter((name) => name && !isRosterControl(name));

/** The saved readings on the transcript clock; undefined when the recording kept none. */
export function readOwnReadings(folder: string, timelineZeroMs: number): OwnReadings | undefined {
    const rows = withoutUnprovenSilence(savedRows(folder));

    if (rows.length === 0) {
        return undefined;
    }

    const speaking: SpeakingObservation[] = [];
    const coverage: EvidenceSpan[] = [];
    const people = new Set<string>();
    const platforms = new Map<MeetingPlatformId, number>();

    for (const [index, row] of rows.entries()) {
        const next = rows[index + 1]?.at;
        const until = next !== undefined && next - row.at <= LONGEST_GAP_MS ? next : row.at + LONE_ROW_MS;
        platforms.set(row.platform, (platforms.get(row.platform) ?? 0) + 1);

        for (const name of personNames([...(row.people ?? []), ...(row.speaking ?? []), ...(row.muted ?? [])])) {
            people.add(name);
        }

        const span = {
            fromSec: roundSec(Math.max(0, row.at - timelineZeroMs)),
            toSec: roundSec(until - timelineZeroMs),
        };

        // The reader started before second 0 of the transcript, and this row ended there too.
        if (span.toSec <= 0) {
            continue;
        }

        speaking.push({
            tSec: span.fromSec,
            speaking: personNames(row.speaking ?? []),
            ...(row.speaking ? {} : { speakingUnknown: true }),
            ...(row.reason ? { reason: row.reason } : {}),
            validUntilSec: span.toSec,
            ...(row.muted ? { muted: personNames(row.muted) } : {}),
        });

        if (!row.speaking || span.toSec <= span.fromSec) {
            continue;
        }

        const last = coverage.at(-1);

        if (last && last.toSec >= span.fromSec) {
            last.toSec = Math.max(last.toSec, span.toSec);
        } else {
            coverage.push(span);
        }
    }

    const platform = [...platforms].sort((a, b) => b[1] - a[1])[0]?.[0];
    return { speaking, coverage, ...(platform ? { platform } : {}), people: [...people] };
}
