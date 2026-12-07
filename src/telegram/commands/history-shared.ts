import * as p from "@genesiscz/utils/prompts/p";
import { openClient, TelegramSessionError } from "../lib/session";
import type { TelegramToolConfig } from "../lib/TelegramToolConfig";
import type { TGClient } from "../lib/TGClient";

/** Prints the error and makes the command exit 1, so an agent can tell a failure from an empty result. */
export function fail(message: string): void {
    p.log.error(message);
    process.exitCode = 1;
}

export async function connectOrFail(config: TelegramToolConfig): Promise<TGClient | null> {
    try {
        return await openClient(config);
    } catch (err) {
        if (err instanceof TelegramSessionError) {
            fail(err.message);
            return null;
        }

        throw err;
    }
}
