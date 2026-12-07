import { isInteractive } from "@genesiscz/utils/cli/is-interactive";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import * as p from "@genesiscz/utils/prompts/p";
import type { Command } from "commander";
import pc from "picocolors";
import { runAuthFlow, saveSignedInSession } from "../lib/session";
import { TelegramToolConfig } from "../lib/TelegramToolConfig";
import { TGClient } from "../lib/TGClient";

function describeUser(firstName: string | undefined, username: string | undefined): string {
    return `${pc.bold(firstName || "")}${username ? ` (@${username})` : ""}`;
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
                const current = TGClient.fromConfig(toolConfig);
                const authorized = await current.connect();

                if (authorized) {
                    const me = await current.getMe();
                    await current.disconnect();
                    p.outro(`The saved session still works: signed in as ${describeUser(me.firstName, me.username)}`);
                    return;
                }

                await current.disconnect();
                p.log.warn("The saved session expired. Sign in again.");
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
                await saveSignedInSession(toolConfig, { apiId, apiHash, session: client.getSessionString(), me });
                p.outro(`Session saved for ${describeUser(me.firstName, me.username)}. Watched chats are unchanged.`);
            } finally {
                await client.disconnect();
            }
        });
}
