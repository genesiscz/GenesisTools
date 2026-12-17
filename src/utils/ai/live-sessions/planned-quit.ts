import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { toolDataDir } from "@genesiscz/utils/storage/root";

const { log } = logger.scoped("planned-quit");

/** How long a note counts: the agent quits within seconds of its exit command. */
export const PLANNED_QUIT_TTL_MS = 2 * 60_000;

function notePath(agent: AccountProviderAlias, sessionId: string): string {
    return join(toolDataDir(agent, "planned-quits"), `${sessionId.replace(/[^a-zA-Z0-9-]/g, "_")}.json`);
}

function writeNote(path: string, at: number): void {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `${SafeJSON.stringify({ at })}\n`, "utf8");
}

/**
 * Notes that a tool is about to quit this session on purpose and will resume it itself (`tools cmux agents restart`),
 * so the agent's launcher asks nothing when the agent quits: `tools claude run` skips its "switch to another
 * account?" question, which would hold the tab the resume command is typed into.
 */
export function notePlannedQuit(agent: AccountProviderAlias, sessionId: string, now = Date.now()): number {
    writeNote(notePath(agent, sessionId), now);
    log.debug({ agent, sessionId }, "a planned quit was noted");
    return now;
}

/** Takes back the note written at `notedAt` (a quit that was never sent); a newer note of the session stays. */
export function cancelPlannedQuit(agent: AccountProviderAlias, sessionId: string, notedAt: number): void {
    const path = notePath(agent, sessionId);

    try {
        const parsed: unknown = existsSync(path) ? SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }) : null;
        const at = typeof parsed === "object" && parsed !== null && "at" in parsed ? Number(parsed.at) : Number.NaN;

        if (at === notedAt) {
            writeNote(path, 0);
            log.debug({ agent, sessionId }, "a planned quit note was taken back");
        }
    } catch (error) {
        log.debug({ error, path }, "a planned quit note could not be read; it ages out by itself");
    }
}

/** Whether a quit of this session was noted in the last `PLANNED_QUIT_TTL_MS`. The note is used up: a second take is false. */
export function takePlannedQuit(agent: AccountProviderAlias, sessionId: string, now = Date.now()): boolean {
    const path = notePath(agent, sessionId);

    if (!existsSync(path)) {
        return false;
    }

    try {
        const parsed: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
        const at = typeof parsed === "object" && parsed !== null && "at" in parsed ? Number(parsed.at) : Number.NaN;
        const fresh = Number.isFinite(at) && at > 0 && now - at >= 0 && now - at < PLANNED_QUIT_TTL_MS;

        if (fresh) {
            // Spent in place: the next quit of this session is the person's own.
            writeNote(path, 0);
        }

        log.debug({ agent, sessionId, fresh }, "a planned quit note was read");
        return fresh;
    } catch (error) {
        log.debug({ error, path }, "a planned quit note could not be read; the quit counts as the person's own");
        return false;
    }
}
