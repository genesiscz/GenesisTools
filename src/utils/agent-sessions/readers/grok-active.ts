/**
 * Grok's 'activeSince': a session is '<sessions root>/<url-encoded cwd>/<session id>/', and every update appends to
 * its 'updates.jsonl', so that file's time says when the session last worked and the folder name is its working
 * folder. Hook path: no logger, a folder it cannot read is skipped.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { nativeSessionRoots } from "@genesiscz/utils/providers/session-paths";
import type { ActiveSession, ActiveSessionsRead } from "../types";

function list(dir: string): string[] {
    try {
        return readdirSync(dir);
    } catch {
        // A file, or a folder that went away: nothing below it.
        return [];
    }
}

export function grokActiveSince(
    since: number,
    roots: readonly string[] = nativeSessionRoots("grok")
): ActiveSessionsRead {
    const sessions: ActiveSession[] = [];

    for (const root of roots) {
        for (const encoded of list(root)) {
            if (!encoded.startsWith("%2F")) {
                continue;
            }

            let cwd: string;

            try {
                cwd = decodeURIComponent(encoded);
            } catch {
                continue;
            }

            for (const id of list(join(root, encoded))) {
                let mtime: number;

                try {
                    mtime = statSync(join(root, encoded, id, "updates.jsonl")).mtimeMs;
                } catch {
                    // A session folder without updates yet, or a file beside the session folders.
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
