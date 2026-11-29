import { logger, out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { HeurekaBrowserError } from "../lib/browser";
import { HeurekaClient } from "../lib/heureka";

export interface GlobalOptions {
    json?: boolean;
    cache?: boolean;
    port?: number;
}

/** One client for the run (one tab, one cache), closed at the end; `-v` logs the request count. */
export async function withClient(command: Command, run: (client: HeurekaClient, json: boolean) => Promise<void>) {
    const opts = command.optsWithGlobals<GlobalOptions>();
    const client = new HeurekaClient({ port: opts.port });
    client.requests.enabled = opts.cache !== false;
    try {
        await run(client, opts.json ?? false);
    } catch (error) {
        logger.debug({ error }, "heureka command failed");
        out.log.error(error instanceof Error ? error.message : String(error));
        if (error instanceof HeurekaBrowserError) {
            process.exitCode = 2;
        } else {
            process.exitCode = 1;
        }
    } finally {
        await client.close();
        logger.debug({ ...client.requests.stats }, client.requests.summary());
    }
}

/** "33 938 Kč". */
export function czk(value: number | undefined): string {
    if (value === undefined) {
        return "";
    }

    return `${Math.round(value)
        .toLocaleString("cs-CZ")
        .replace(/\u00a0/g, " ")} Kč`;
}
