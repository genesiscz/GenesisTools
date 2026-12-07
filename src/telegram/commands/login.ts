import { withTimeout } from "@genesiscz/utils/async";
import { isInteractive } from "@genesiscz/utils/cli/is-interactive";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import * as p from "@genesiscz/utils/prompts/p";
import type { Command } from "commander";
import pc from "picocolors";
import { connectWithDeadline, disconnectWithDeadline, runAuthFlow, saveSignedInSession } from "../lib/session";
import { TelegramToolConfig } from "../lib/TelegramToolConfig";
import { TGClient } from "../lib/TGClient";

/** The whole saved-session check (connect and identity lookup) gets this long. */
const SAVED_SESSION_DEADLINE_MS = 30_000;

function describeUser(firstName: string | undefined, username: string | undefined): string {
    return `${pc.bold(firstName || "")}${username ? ` (@${username})` : ""}`;
}

/**
 * Connects with the saved session and reads its identity, both within SAVED_SESSION_DEADLINE_MS. Returns the signed-in user's label when the session
 * still works; null when it expired or the check failed, after one warning line, so login goes on to sign in again.
 * The client is disconnected on every path.
 */
async function checkSavedSession(toolConfig: TelegramToolConfig): Promise<string | null> {
    const current = TGClient.fromConfig(toolConfig);
    const startedAt = Date.now();

    try {
        if (!(await connectWithDeadline(current, SAVED_SESSION_DEADLINE_MS))) {
            p.log.warn("The saved session expired. Sign in again.");
            return null;
        }

        const left = Math.max(1, SAVED_SESSION_DEADLINE_MS - (Date.now() - startedAt));
        const me = await withTimeout(
            current.getMe(),
            left,
            new Error(`Telegram did not confirm the account within ${SAVED_SESSION_DEADLINE_MS / 1000} s`)
        );
        return describeUser(me.firstName, me.username);
    } catch (err) {
        p.log.warn(
            `Could not check the saved session (${err instanceof Error ? err.message : String(err)}). Sign in again.`
        );
        return null;
    } finally {
        await disconnectWithDeadline(current);
    }
}

export function registerLoginCommand(program: Command): void {
    program
        .command("login")
        .description("Sign in again; keeps the watched chats and their settings")
        .action(async () => {
            if (!isInteractive()) {
                p.log.error(
                    `login asks for your phone number and a code, so it needs a terminal. Run it in one: ${toolCommand("telegram login")}`
                );
                process.exitCode = 1;
                return;
            }

            p.intro(pc.bgMagenta(pc.white(" telegram login ")));

            const toolConfig = new TelegramToolConfig();
            const existing = await toolConfig.load();

            if (existing?.session) {
                const stillSignedIn = await checkSavedSession(toolConfig);

                if (stillSignedIn) {
                    p.outro(`The saved session still works: signed in as ${stillSignedIn}`);
                    return;
                }
            }

            const apiId = toolConfig.getApiId();
            const apiHash = toolConfig.getApiHash();
            const client = new TGClient(apiId, apiHash);

            try {
                const ok = await runAuthFlow(client);

                if (!ok) {
                    process.exitCode = 1;
                    p.outro("Sign-in failed. Nothing was saved.");
                    return;
                }

                const me = await client.getMe();
                const { accountChanged } = await saveSignedInSession(toolConfig, {
                    apiId,
                    apiHash,
                    session: client.getSessionString(),
                    me,
                });

                if (accountChanged) {
                    p.log.warn(
                        `This is another Telegram account than the saved one; the watched chats are still the previous account's. Pick this account's chats with: ${toolCommand("telegram configure")}`
                    );
                }

                p.outro(`Session saved for ${describeUser(me.firstName, me.username)}. Watched chats are unchanged.`);
            } finally {
                await client.disconnect();
            }
        });
}
