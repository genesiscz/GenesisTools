import { mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { spawnToolDetached } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { askHubServer, type HubServerProbe } from "./client";

/** A server that dies at start must not be restarted every minute: one start per five minutes at most. */
const START_EVERY_MS = 5 * 60_000;

export type EnsureHubServerResult = "answers" | "busy" | "started" | "started recently" | "start failed";

/**
 * Starts the resident hub server (`tools hub serve`, detached, plain TypeScript) when nothing listens on its socket,
 * so callers other than GenesisTools.app (the usage daemon) get its warm answers too. The app is not needed for
 * this, and nothing waits for the start: a caller that asked does its own work this time. A busy server is left
 * alone, and two starts cannot make two servers (the server's start runs under a lock and exits when another
 * answers). The server still exits after 10 minutes with no connection.
 */
export async function ensureHubServer({
    probe = () => askHubServer("health", { timeoutMs: 1000 }),
    start = () => spawnToolDetached(["hub", "serve"]),
    stampPath = toolDataDir("hub", "server-started-at"),
    now = Date.now(),
    afterDrain = false,
}: {
    probe?: () => Promise<HubServerProbe>;
    start?: () => number;
    stampPath?: string;
    now?: number;
    /**
     * The caller saw the last server drain on purpose (new code, `--drain`): its successor may start inside the five
     * minutes, which only hold back a server that keeps dying.
     */
    afterDrain?: boolean;
} = {}): Promise<EnsureHubServerResult> {
    try {
        const { state } = await probe();

        if (state !== "absent") {
            return state;
        }

        await mkdir(dirname(stampPath), { recursive: true });

        // The check and the stamp under one lock: two callers that find no server at once start it once.
        return await withFileLock(`${stampPath}.lock`, async (): Promise<EnsureHubServerResult> => {
            const lastStart = await stat(stampPath).then(
                (status) => status.mtimeMs,
                (err: unknown) => {
                    logger.debug({ err, stampPath }, "[hub-server] no earlier start recorded");
                    return 0;
                }
            );

            if (!afterDrain && now - lastStart < START_EVERY_MS) {
                return "started recently";
            }

            await Bun.write(stampPath, `${now}\n`);
            const pid = start();
            // Debug: a CLI asks this in the background, and its own output (a Monitor's lines) must stay clean.
            logger.debug({ pid }, `[hub-server] nothing answered on the socket; started ${toolCommand("hub serve")}`);
            return "started";
        });
    } catch (err) {
        // The server is optional: a caller that asked builds its own answer, so a failed start must never fail it.
        logger.warn({ err, stampPath }, "[hub-server] could not start the server");
        return "start failed";
    }
}
