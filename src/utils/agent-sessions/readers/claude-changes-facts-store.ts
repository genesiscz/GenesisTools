import { readFileSync } from "node:fs";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import type { FoldedFacts } from "./claude-changes-facts";

const strings = z.array(z.string());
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
const numbers = z.array(z.tuple([z.string(), z.number()]));
const file = z.object({
    ino: position,
    consumed: position,
    mark: z.string(),
    facts: z.object({
        ledger: z.array(ledger),
        calls: z.array(call),
        promptIds: strings,
        cwds: strings,
        texts: z.array(z.tuple([z.string(), z.object({ text: z.string(), source: z.string(), at: time }).nullable()])),
        errorIds: strings,
        resultIds: strings,
        finishedTurns: z.array(z.tuple([z.string(), z.string().nullable()])),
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
                        calls: new Map(facts.calls.map((entry) => [entry.id, entry])),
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
