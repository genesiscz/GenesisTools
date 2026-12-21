import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { nativeRootsKey } from "@genesiscz/utils/providers/session-paths";
import { isTestProcess } from "@genesiscz/utils/test-process";
import { callHubServer, type HubServerEnd, subscribeHubServer } from "./client";
import type { CallResult } from "./protocol";

/** A server that is not running is started for the next ask, at most once per five minutes (`ensureHubServer`). */
function startForNextAsk(why: string, afterDrain = false): void {
    // A test runs under a sandbox home: a server started there would outlive the test.
    if (isTestProcess()) {
        return;
    }

    void import("./ensure")
        .then(({ ensureHubServer }) => ensureHubServer({ afterDrain }))
        .then((state) => logger.debug({ why, state }, "[hub-server first] no answer; the server is asked to run"))
        .catch((err: unknown) => logger.debug({ err }, "[hub-server first] could not start the hub server"));
}

/**
 * Ask the resident hub server first, for any CLI command it has a door for: the same argv, answered from its warm
 * caches. Null when the server is off (`GENESIS_HUB_SERVER=0`), absent, has no door, reads other provider roots, or
 * does not answer in time: the caller then does the work itself, and an absent server is started for the next ask.
 */
export async function hubServerFirst({
    argv,
    timeoutMs,
}: {
    argv: string[];
    timeoutMs: number;
}): Promise<CallResult | null> {
    if (!env.tools.hubServerEnabled()) {
        return null;
    }

    const answered = await callHubServer({ argv, timeoutMs, rootsKey: nativeRootsKey() });
    if (!answered) {
        startForNextAsk(argv.slice(0, 3).join(" "));
    }

    return answered;
}

/**
 * Follow a stream door of the resident hub server (`op: "subscribe"`): each line it writes reaches `onLine`. Null when
 * the server is off, absent, has no door for this argv, or does not accept the stream in time; the caller then runs
 * the stream itself, as it does when the end says `other-roots`.
 */
export async function hubServerStreamFirst({
    argv,
    onLine,
    signal,
    afterDrain = false,
}: {
    argv: string[];
    onLine: (line: string) => void;
    signal: AbortSignal;
    /** The last stream ended because its server drained on purpose: start the successor now if none runs. */
    afterDrain?: boolean;
}): Promise<HubServerEnd | null> {
    if (!env.tools.hubServerEnabled()) {
        return null;
    }

    const end = await subscribeHubServer({ argv, onLine, signal, rootsKey: nativeRootsKey() });
    if (!end) {
        startForNextAsk(argv.slice(0, 3).join(" "), afterDrain);
    }

    return end;
}

/** True when a caller should wait for the hub server: it is on, and this is no test (a test never starts one). */
export function hubServerWanted(): boolean {
    return env.tools.hubServerEnabled() && !isTestProcess();
}
