/**
 * Grok's 'activeSince': a session is '<sessions root>/<url-encoded cwd>/<session id>/', and every update appends to
 * its 'updates.jsonl', so that file's time says when the session last worked and the folder name is its working
 * folder (`%2Fprojects%2Fshop`, or `C%3A%5Cproj` on Windows). A folder it cannot read is skipped; a failure other than
 * a missing folder is logged.
 */
import { readdirSync, statSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { nativeSessionRoots } from "@genesiscz/utils/providers/session-paths";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import type { ActiveSession, ActiveSessionsRead } from "../types";

/** A path that is gone, or that is a file where a folder was expected: nothing to report. */
function isGone(err: unknown): boolean {
    return isMissingFileError(err) || (err instanceof Error && "code" in err && err.code === "ENOTDIR");
}

function list(dir: string): string[] {
    try {
        return readdirSync(dir);
    } catch (err) {
        // A file, or a folder that went away: nothing below it.
        if (!isGone(err)) {
            logger.debug({ err, dir }, "[active] a Grok sessions folder is not readable");
        }

        return [];
    }
}

/** The working folder a session folder's name encodes, a POSIX or a Windows path; null for any other name. */
function cwdOf(encoded: string): string | null {
    let cwd: string;

    try {
        cwd = decodeURIComponent(encoded);
    } catch (err) {
        logger.debug({ err, encoded }, "[active] a Grok session folder name does not decode");
        return null;
    }

    return posix.isAbsolute(cwd) || win32.isAbsolute(cwd) ? cwd : null;
}

export function grokActiveSince(
    since: number,
    roots: readonly string[] = nativeSessionRoots("grok")
): ActiveSessionsRead {
    const sessions: ActiveSession[] = [];

    for (const root of roots) {
        for (const encoded of list(root)) {
            const cwd = cwdOf(encoded);

            if (cwd === null) {
                continue;
            }

            for (const id of list(join(root, encoded))) {
                let mtime: number;

                try {
                    mtime = statSync(join(root, encoded, id, "updates.jsonl")).mtimeMs;
                } catch (err) {
                    // A session folder without updates yet, or a file beside the session folders.
                    if (!isGone(err)) {
                        logger.debug({ err, root, encoded, id }, "[active] a Grok session's updates are not readable");
                    }

                    continue;
                }

                if (mtime >= since) {
                    sessions.push({ sessionId: id, cwd, at: mtime });
                }
            }
        }
    }

    return { supported: true, sessions };
}
