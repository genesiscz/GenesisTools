import { readFileSync } from "node:fs";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import type { FoldedFacts } from "./claude-changes-facts";

/** Checked in place, without the copy a schema parse makes of every element (`isStoredCall`). */
const strings = z.custom<string[]>((value) => isStrings(value));
const time = z.number().nullable();
const position = z.number().int().nonnegative();
const ledger = z.object({ id: z.string(), offset: position, at: time });
const call = ledger.extend({
    kind: z.enum(["file", "shell"]),
    dir: z.string().nullable(),
    writes: strings,
    scripts: strings,
    ran: strings,
    ranSince: time,
    sources: strings,
    hasCommand: z.boolean(),
    wildcard: z.boolean(),
});
type StoredCall = z.infer<typeof call>;

function isStrings(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isTime(value: unknown): value is number | null {
    return value === null || typeof value === "number";
}

/**
 * `call` checked in place. A session holds about a hundred thousand calls, and a schema parse copies each one with
 * its four arrays: that copy was most of the 460 MB a 42 MB facts file took to load.
 */
function isStoredCall(value: unknown): value is StoredCall {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }

    const { id, offset, at, kind, dir, writes, scripts, ran, ranSince, sources, hasCommand, wildcard } =
        value as Record<string, unknown>;
    return (
        typeof id === "string" &&
        typeof offset === "number" &&
        Number.isInteger(offset) &&
        offset >= 0 &&
        isTime(at) &&
        (kind === "file" || kind === "shell") &&
        (dir === null || typeof dir === "string") &&
        isStrings(writes) &&
        isStrings(scripts) &&
        isStrings(ran) &&
        isTime(ranSince) &&
        isStrings(sources) &&
        typeof hasCommand === "boolean" &&
        typeof wildcard === "boolean"
    );
}

function isPairs<T>(value: unknown, isSecond: (item: unknown) => item is T): value is Array<[string, T]> {
    return (
        Array.isArray(value) &&
        value.every(
            (item) => Array.isArray(item) && item.length === 2 && typeof item[0] === "string" && isSecond(item[1])
        )
    );
}

function isNumber(value: unknown): value is number {
    return typeof value === "number";
}

function isNullableString(value: unknown): value is string | null {
    return value === null || typeof value === "string";
}

function isLedger(value: unknown): value is z.infer<typeof ledger> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }

    const { id, offset, at } = value as Record<string, unknown>;
    return (
        typeof id === "string" && typeof offset === "number" && Number.isInteger(offset) && offset >= 0 && isTime(at)
    );
}

const numbers = z.custom<Array<[string, number]>>((value) => isPairs(value, isNumber));
const file = z.object({
    ino: position,
    consumed: position,
    mark: z.string(),
    facts: z.object({
        ledger: z.custom<Array<z.infer<typeof ledger>>>((value) => Array.isArray(value) && value.every(isLedger)),
        calls: z.custom<StoredCall[]>((value) => Array.isArray(value) && value.every(isStoredCall)),
        promptIds: strings,
        cwds: strings,
        texts: z.array(z.tuple([z.string(), z.object({ text: z.string(), source: z.string(), at: time }).nullable()])),
        errorIds: strings,
        resultIds: strings,
        finishedTurns: z.custom<Array<[string, string | null]>>((value) => isPairs(value, isNullableString)),
        newestBackupTime: numbers,
        backupOffsets: numbers,
        cursor: z.string().nullable(),
        unplaced: z.boolean(),
        duplicateIds: z.boolean(),
    }),
});

const cachePath = (session: string) => toolDataDir("agents", "changes-facts", "claude", `${session}.json`);
/**
 * The shape on disk. Version 2 (2026-12-09) keeps the scripts a file wrote and what each run of them read, so a run
 * of a known script is no longer a writer of every path.
 */
export const CLAUDE_FACTS_VERSION = 2;
const disk = z.object({ version: z.literal(CLAUDE_FACTS_VERSION), files: z.record(z.string(), file) });
const versioned = z.object({ version: z.number().int() });

/**
 * The older versions this loader migrates. Version 1 did not keep the texts of the scripts a session wrote, so its
 * facts cannot be completed in place: the migration drops them, the next read folds every file again, and the save
 * after it writes the current version.
 */
const REBUILT_VERSIONS: ReadonlySet<number> = new Set([1]);

function callsById(calls: readonly StoredCall[]): Map<string, StoredCall> {
    const byId = new Map<string, StoredCall>();
    for (const entry of calls) {
        byId.set(entry.id, entry);
    }

    return byId;
}

/** These are only candidates: advanceClaudeFacts checks each inode and consumed prefix before using its state. */
export function loadClaudeFacts(session: string): Map<string, FoldedFacts> {
    try {
        const raw = SafeJSON.parse(readFileSync(cachePath(session), "utf8"), { strict: true });
        const { version } = versioned.parse(raw);
        if (version !== CLAUDE_FACTS_VERSION) {
            if (!REBUILT_VERSIONS.has(version)) {
                throw new Error(`unknown Claude changes facts version ${version}`);
            }

            logger.debug(
                { session, version, to: CLAUDE_FACTS_VERSION },
                "rebuilding Claude changes facts of an older version"
            );
            return new Map();
        }

        const saved = disk.parse(raw);
        return new Map(
            Object.entries(saved.files).map(([path, { ino, consumed, mark, facts }]) => [
                path,
                {
                    ino,
                    consumed,
                    mark,
                    start: 0,
                    size: consumed,
                    mtime: 0,
                    ctime: 0,
                    state: {
                        ...facts,
                        ledger: new Map(facts.ledger.map((entry) => [entry.id, entry])),
                        calls: callsById(facts.calls),
                        promptIds: new Set(facts.promptIds),
                        cwds: new Set(facts.cwds),
                        texts: new Map(facts.texts),
                        errorIds: new Set(facts.errorIds),
                        resultIds: new Set(facts.resultIds),
                        finishedTurns: new Map(facts.finishedTurns),
                        newestBackupTime: new Map(facts.newestBackupTime),
                        backupOffsets: new Map(facts.backupOffsets),
                    },
                },
            ])
        );
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error, session }, "rebuilding unreadable Claude changes facts");
        }
        return new Map();
    }
}

/** Writes nothing under `GENESIS_TOOLS_CHANGES_READ_ONLY=1`, which a diagnostic (an audit, a benchmark) sets. */
export function saveClaudeFacts(session: string, folds: ReadonlyMap<string, FoldedFacts>): void {
    if (env.agents.isChangesReadOnly()) {
        logger.debug({ session }, "read-only changes: Claude changes facts not saved");
        return;
    }

    const files = Object.fromEntries(
        Array.from(folds, ([path, { ino, consumed, mark, state }]) => [
            path,
            {
                ino,
                consumed,
                mark,
                facts: {
                    ...state,
                    ledger: [...state.ledger.values()],
                    calls: [...state.calls.values()],
                    promptIds: [...state.promptIds],
                    cwds: [...state.cwds],
                    texts: [...state.texts],
                    errorIds: [...state.errorIds],
                    resultIds: [...state.resultIds],
                    finishedTurns: [...state.finishedTurns],
                    newestBackupTime: [...state.newestBackupTime],
                    backupOffsets: [...state.backupOffsets],
                },
            },
        ])
    );
    try {
        atomicWriteFileSync(
            cachePath(session),
            SafeJSON.stringify({ version: CLAUDE_FACTS_VERSION, files }, { strict: true }),
            {
                mode: 0o600,
            }
        );
    } catch (error) {
        logger.debug({ error, session }, "could not save Claude changes facts");
    }
}
