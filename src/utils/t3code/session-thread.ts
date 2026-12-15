import { loadPins } from "@genesiscz/utils/agent-sessions/pins";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { t3SessionThreads, t3ThreadsOfSessions } from "./session-threads";
import { t3Home } from "./thread-env";
import {
    openT3DesktopLink,
    readT3ThreadPlace,
    readT3ThreadPlaces,
    t3EnvironmentId,
    t3ThreadDesktopLink,
} from "./thread-place";

const { log } = logger.scoped("t3code:thread");

/**
 * The T3 Code thread a session runs in, for every agent T3 Code runs (Claude, Codex). T3 Code's own state names the
 * thread of each native session (`t3SessionThreads`); that is the only record for a Codex thread, which writes no
 * SessionStart pin. The newer of the newest pin and T3 Code's last run decides, as in the session list
 * (`t3ThreadHolding`): a session resumed later in a terminal pins again with no host, so it no longer names the
 * thread, until T3 Code runs it again. A pinned T3 thread that T3 Code's state does not
 * list (an older T3 Code, an unreadable database) still counts. Undefined for a session no T3 thread runs.
 */
export async function t3ThreadOfSession({
    sessionId,
    homeDir = t3Home(env.getProcessEnv()),
}: {
    sessionId: string;
    homeDir?: string;
}): Promise<string | undefined> {
    const pins = await loadPins({ readOnly: true });
    return t3ThreadsOfSessions({ sessionIds: [sessionId], threads: t3SessionThreads(homeDir), pins }).get(sessionId);
}

/**
 * The title of the T3 Code thread each asked session runs in, by session id, from T3 Code's local state: one read of
 * the threads, one of the pins and one of the places for all of them. A session no T3 thread runs, or a thread with
 * no title, is absent.
 */
export async function t3ThreadTitles(
    sessionIds: readonly string[],
    homeDir: string = t3Home(env.getProcessEnv())
): Promise<Map<string, string>> {
    const titles = new Map<string, string>();

    if (sessionIds.length === 0) {
        return titles;
    }

    const holding = t3ThreadsOfSessions({
        sessionIds,
        threads: t3SessionThreads(homeDir),
        pins: await loadPins({ readOnly: true }),
    });

    if (holding.size === 0) {
        return titles;
    }

    const places = readT3ThreadPlaces([...new Set(holding.values())], homeDir);

    for (const [sessionId, threadId] of holding) {
        const title = places.get(threadId)?.title?.trim();

        if (title) {
            titles.set(sessionId, title);
        }
    }

    return titles;
}

export type T3ThreadOpen = { opened: true; title: string; link: string } | { opened: false; reason: string };

/**
 * Opens the T3 Code thread a session runs in, in the T3 Code app, from T3 Code's local state: no server call. Undefined
 * when no T3 thread runs the session, so the caller looks for its terminal instead.
 */
export async function openT3ThreadOfSession({
    sessionId,
    activate = true,
    homeDir = t3Home(env.getProcessEnv()),
}: {
    sessionId: string;
    activate?: boolean;
    homeDir?: string;
}): Promise<T3ThreadOpen | undefined> {
    const threadId = await t3ThreadOfSession({ sessionId, homeDir });
    if (!threadId) {
        return undefined;
    }

    const environmentId = t3EnvironmentId(homeDir);
    if (!environmentId) {
        return { opened: false, reason: "T3 Code has no environment id here, so the thread has no link" };
    }

    const link = t3ThreadDesktopLink({ environmentId, threadId });
    const opened = await openT3DesktopLink({ link, activate });
    if (!opened.opened) {
        return { opened: false, reason: opened.reason };
    }

    const title = readT3ThreadPlace(threadId, homeDir)?.title ?? threadId;
    log.info({ sessionId, threadId }, "opened the session's T3 Code thread");
    return { opened: true, title, link };
}
