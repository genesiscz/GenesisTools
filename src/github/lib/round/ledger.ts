/**
 * What the engine told each thread of one PR. GitHub is the truth for "was it answered"; this file is only a hint: it
 * says which threads were finished and remembers which verdict a thread was told, so a changed one is said again.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import type { Verdict } from "./reply-file";
import { splitRepo } from "./threads";

export interface LedgerEntry {
    verdict: Verdict;
    replyHash: string;
    postedAt?: string;
    resolvedAt?: string;
}

export interface RoundLedger {
    read(): Record<string, LedgerEntry>;
    /** Merges the entries into the file; overlapping runs never drop each other's. */
    write(entries: Record<string, LedgerEntry>): Promise<void>;
}

export function ledgerPath(repo: string, pr: number): string {
    const { owner, name } = splitRepo(repo);
    return genesisToolsDir("github", "rounds", `${owner}-${name}-${pr}.json`);
}

export function fileLedger(repo: string, pr: number): RoundLedger {
    const path = ledgerPath(repo, pr);
    const read = (): Record<string, LedgerEntry> => {
        if (!existsSync(path)) {
            return {};
        }

        try {
            return SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }) ?? {};
        } catch (error) {
            logger.warn({ error, path }, "github round: unreadable ledger, GitHub decides alone");
            return {};
        }
    };

    return {
        read,
        async write(entries) {
            mkdirSync(dirname(path), { recursive: true });
            await withFileLock(`${path}.lock`, async () => {
                atomicWriteFileSync(path, `${SafeJSON.stringify({ ...read(), ...entries }, null, 2)}\n`);
            });
        },
    };
}
