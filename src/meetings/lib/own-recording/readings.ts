import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readLastLines } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { readJsonlRows } from "@genesiscz/utils/jsonl";
import { logger } from "@genesiscz/utils/logger";
import { type CallReading, callReadingSchema } from "@genesiscz/utils/meetings/call-reading";
import { isRosterControl } from "@genesiscz/utils/meetings/people";
import type { MeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import type { EvidenceSpan } from "@genesiscz/utils/meetings/sources";
import type { SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import { LineClock } from "../sound-clock";

const { log } = logger.scoped("meetings-call-readings");

export const CALL_READINGS_FILE = "call-readings.jsonl";
/** An unchanged reading is written again this often, so a silent file means a reader that is gone. */
export const LIFE_SIGN_MS = 60_000;
/** A row followed by a longer gap than this had no reader behind it: the Mac slept, or the recorder died. */
export const LONGEST_GAP_MS = LIFE_SIGN_MS * 1.25;
/** How long a row still holds when nothing followed it. */
export const LONE_ROW_MS = 2_000;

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

/** What is known of the call's window: it is there (also covered or minimized), it is gone, or nobody read it. */
export type CallSight = "seen" | "gone" | "unread";

/**
 * What the reader beside the recording says of the call's window now. Only a fresh row counts, because a reader that
 * lives writes one a minute while it has a call.
 */
export function lastCallSight(folder: string, options: { platform: MeetingPlatformId; now: number }): CallSight {
    const path = join(folder, CALL_READINGS_FILE);

    if (!existsSync(path)) {
        return "unread";
    }

    const rows = readLastLines(path).lines.flatMap((line) => {
        try {
            const row = callReadingSchema.parse(SafeJSON.parse(line, { strict: true }));
            return row.platform === options.platform ? [row] : [];
        } catch (error) {
            log.debug({ error, folder }, "skipped a damaged call reading");
            return [];
        }
    });
    const newest = rows.at(-1);

    if (!newest || options.now - newest.at > LONGEST_GAP_MS) {
        return "unread";
    }

    // A failed read says nothing of the window, and a cut tree that showed no list says nothing either (the reader
    // writes it also long after a call). So the last row that told something counts, while it is fresh.
    const told = rows.findLast(
        (row) =>
            options.now - row.at <= LONGEST_GAP_MS &&
            row.reason !== "read-failed" &&
            !(row.reason === "partial-tree" && !row.speaking && !row.muted && !row.people)
    );

    if (!told) {
        return "unread";
    }

    // No list and no reason: the reader stopped at the end of the call.
    const ended = !told.reason && !told.speaking && !told.muted && !told.people;
    return ended || told.reason === "no-window" ? "gone" : "seen";
}

/** Every saved row in time order, as the reader wrote it. */
export function savedCallReadings(folder: string): CallReading[] {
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

const roundSec = (sec: number) => Math.round(sec * 1000) / 1000;
export const personNames = (names: readonly string[]) =>
    names.map((name) => name.normalize("NFC").trim()).filter((name) => name && !isRosterControl(name));

/** The saved readings on the transcript clock; undefined when the recording kept none. */
export function readOwnReadings(folder: string, timelineZeroMs: number): OwnReadings | undefined {
    const clock = LineClock.of(folder, timelineZeroMs);
    const rows = withoutUnprovenSilence(savedCallReadings(folder));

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

        // What was read while the source recorded nothing is on no line.
        for (const placed of clock.placed(row.at, until)) {
            const span = { fromSec: roundSec(Math.max(0, placed.fromSec)), toSec: roundSec(placed.toSec) };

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
    }

    const platform = [...platforms].sort((a, b) => b[1] - a[1])[0]?.[0];
    return { speaking, coverage, ...(platform ? { platform } : {}), people: [...people] };
}
