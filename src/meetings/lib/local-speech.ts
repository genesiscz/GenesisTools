import { constants, Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { logger } from "@genesiscz/utils/logger";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";

export interface LocalSpeech {
    ts: number;
    text: string;
}

const CLOCK_TOLERANCE_MS = 15_000;

/** The speech history `tools say` keeps; its SQLite WAL beside it holds the calls not yet checkpointed. */
export function localSpeechDbPath(): string {
    return toolDataDir("say", "calls.db");
}

/** What SQLite answers when it may not create the `-shm` file: in a sandbox, and in a read-only folder. */
const NO_WRITE_ACCESS_CODES = new Set<unknown>(["SQLITE_CANTOPEN", "SQLITE_READONLY_DIRECTORY"]);

/** Whether calls wait in the WAL beside the database, which an immutable read would not see. */
function hasPendingWal(file: string): boolean {
    return (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

/**
 * Runs `read` on the speech database. A read-only open of a WAL database still creates its `-shm` file, so a process
 * that may not write in that folder (a sandboxed run) is refused. With no WAL content the file alone is complete, and
 * it is read as immutable, which creates nothing.
 */
function readSpeechDb<T>(file: string, read: (db: Database) => T): T {
    const readWith = (db: Database): T => {
        try {
            return read(db);
        } finally {
            db.close();
        }
    };

    try {
        return readWith(new Database(file, { readonly: true }));
    } catch (error) {
        const refused = error instanceof Error && "code" in error && NO_WRITE_ACCESS_CODES.has(error.code);

        if (!refused || hasPendingWal(file)) {
            throw error;
        }

        logger.debug({ error, file }, "local speech history: no write access beside it, reading it as immutable");
        const url = `${pathToFileURL(file).href}?immutable=1`;
        return readWith(new Database(url, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI));
    }
}

/** Reads only completed audible calls, without creating or migrating the speech database. */
export function localSpeechDuring(options: { start: string; end?: string; dbPath?: string }): LocalSpeech[] {
    const file = options.dbPath ?? localSpeechDbPath();
    if (!existsSync(file)) {
        return [];
    }
    const from = Date.parse(options.start);
    const until = options.end ? Date.parse(options.end) : from + 24 * 3600_000;
    try {
        return readSpeechDb(file, (db) =>
            db
                .query<LocalSpeech, [number, number]>(
                    "SELECT ts, text FROM calls WHERE status = 'spoken' AND ts BETWEEN ? AND ? ORDER BY ts"
                )
                .all(from - CLOCK_TOLERANCE_MS, until + CLOCK_TOLERANCE_MS)
        );
    } catch (error) {
        logger.warn({ error, file }, "local speech history could not be read");
        return [];
    }
}

function speechWords(text: string): string[] {
    return (
        text
            .normalize("NFC")
            .toLowerCase()
            .match(/[\p{L}\p{N}]+/gu) ?? []
    );
}

function matchesSpeechCall(spoken: string[], heard: string[]): boolean {
    // A short notification must match exactly: one changed word can reverse its meaning.
    const tolerance = spoken.length <= 2 ? 0 : Math.min(2, Math.floor(spoken.length / 2));
    if (!spoken.length || !heard.length || Math.abs(spoken.length - heard.length) > tolerance) {
        return false;
    }
    function matches(from: number, at: number, remaining: number): boolean {
        while (from < spoken.length && at < heard.length && spoken[from] === heard[at]) {
            from++;
            at++;
        }
        if (from === spoken.length || at === heard.length) {
            return spoken.length - from + heard.length - at <= remaining;
        }
        return (
            remaining > 0 &&
            (matches(from + 1, at + 1, remaining - 1) ||
                matches(from + 1, at, remaining - 1) ||
                matches(from, at + 1, remaining - 1))
        );
    }
    return matches(0, 0, tolerance);
}

export function localSpeechLines(options: {
    transcript: TranscriptEntry[];
    start: string;
    calls: LocalSpeech[];
}): Array<{ index: number; fromSec: number; text: string }> {
    if (!options.calls.length) {
        return [];
    }
    const start = Date.parse(options.start);
    const calls = options.calls.map((call) => ({ ts: call.ts, words: speechWords(call.text) }));
    return options.transcript.flatMap((line, index) => {
        if (line.startSec === undefined) {
            return [];
        }
        const ts = start + line.startSec * 1000;
        const heard = speechWords(line.text);
        const matched = calls.some(
            (call) => Math.abs(call.ts - ts) <= CLOCK_TOLERANCE_MS && matchesSpeechCall(call.words, heard)
        );
        return matched ? [{ index, fromSec: line.startSec, text: line.text }] : [];
    });
}
