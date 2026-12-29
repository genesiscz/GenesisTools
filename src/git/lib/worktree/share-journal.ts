import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { toolDataDir } from "@genesiscz/utils/storage/root";

/** One worktree whose files were shared, or should have been: the first place to look when something seems odd. */
export interface ShareRun {
    at: string;
    /** `hook`: the global git hook. `init`: the repository's own hook. `manual`: someone named the folder. */
    how: "hook" | "init" | "manual";
    worktree: string;
    from: string;
    /** `node_modules` and `vendor`, not the tracked files. */
    dependencies?: boolean;
    shared?: number;
    bytes?: number;
    kept?: number;
    ms: number;
    error?: string;
}

export function shareJournalPath(): string {
    return toolDataDir("git", "worktree-share.jsonl");
}

/** Never throws: a full disk must not fail the checkout that called it. */
export function recordShareRun(run: ShareRun): void {
    const path = shareJournalPath();

    try {
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, `${SafeJSON.stringify(run, { strict: true })}\n`);
    } catch (err) {
        logger.warn({ err, path }, "worktree share run not recorded");
    }
}

/** The newest runs, newest first. A torn line is skipped. */
export function recentShareRuns(limit: number): ShareRun[] {
    const path = shareJournalPath();

    if (!existsSync(path)) {
        return [];
    }

    const runs: ShareRun[] = [];

    for (const line of readFileSync(path, "utf8").trimEnd().split("\n").reverse()) {
        if (runs.length >= limit) {
            break;
        }

        try {
            runs.push(SafeJSON.parse(line, { strict: true }) as ShareRun);
        } catch (err) {
            logger.debug({ err, line: line.slice(0, 80) }, "unreadable worktree share line");
        }
    }

    return runs;
}
