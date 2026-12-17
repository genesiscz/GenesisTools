/**
 * `tools work connector`: a connector's own door on this machine. `api` saves the address and the token of its HTTP
 * API; `check` proves that the connector reaches the outside system. The token comes from standard input or a hidden
 * prompt, never from a flag, so it reaches no shell history and no log.
 */
import { isInteractive } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { defineFormatter, emit } from "@genesiscz/utils/output/formatter";
import { errorDiagnostic, failReply } from "@genesiscz/utils/output/reply";
import * as p from "@genesiscz/utils/prompts/p";
import { connectorConfigOf } from "@genesiscz/utils/work/connectors/config";
import { projectRuleLoader } from "@genesiscz/utils/work/rules/load";
import type { Command } from "commander";
import { actorHere } from "../adapters/actor";
import {
    type ApiDoorSaved,
    type ConnectorCheck,
    checkConnector,
    hasApiToken,
    saveApiDoor,
} from "../lib/connector-setup";
import { cliDoor } from "./emit";

const savedFormatter = defineFormatter<ApiDoorSaved>({
    text: (d) => [
        d.tokenSaved
            ? `saved the token of ${d.connector} in the vault (${d.secret})`
            : `kept the token in the vault (${d.secret})`,
        `set the API door of ${d.connector} for ${d.project} in ${d.file}: ${d.baseUrl}`,
        d.inUse
            ? "the API is now the way in use"
            : `the way in use did not change; ${toolCommand("work connector api", d.connector, "--project", d.project, "--use")} switches to the API`,
    ],
});

const checkFormatter = defineFormatter<ConnectorCheck>({
    text: (d) => [
        `${d.connector} for ${d.project}: ${d.enabled ? "on" : "off"}, ${d.status}`,
        ...(d.reached !== undefined ? [d.reached] : []),
    ],
});

/** The token: standard input when it is piped, else a hidden prompt. An empty answer is no token. */
async function readToken(saved: boolean): Promise<string | undefined> {
    if (!isInteractive()) {
        const piped = (await Bun.stdin.text()).trim();
        return piped === "" ? undefined : piped;
    }

    const typed = await p.password({
        message: saved ? "The API token (Enter keeps the saved one)" : "The API token",
    });

    return typeof typed === "string" && typed.trim() !== "" ? typed.trim() : undefined;
}

function hereLoader() {
    const here = actorHere({ model: false });
    return { project: here.project, load: projectRuleLoader({ project: here.project, repoRoot: here.actor.repoRoot }) };
}

/** The address a connector's section already names for its API door. */
function savedAddressOf(settings: unknown): string | undefined {
    if (settings === null || typeof settings !== "object" || !("api" in settings)) {
        return undefined;
    }

    const api = settings.api;
    return api !== null && typeof api === "object" && "baseUrl" in api && typeof api.baseUrl === "string"
        ? api.baseUrl
        : undefined;
}

export function registerConnectorCommand(program: Command): void {
    const connector = program
        .command("connector")
        .description("A connector's own door on this machine: its API address and token, and a check that it answers");

    connector
        .command("api")
        .description(
            "Save the HTTP API door of a connector: the address, and a token that goes into the vault (piped on standard input, or typed at a hidden prompt)"
        )
        .argument("<connector>", "the connector's id, e.g. tracker")
        .option("--base-url <url>", "the address of the outside system; without it the saved address stays")
        .option("--project <name>", "the project whose section gets the door (default: the project here)")
        .option("--use", "also make the API the way in use (settings.transport)")
        .option("--json", "print the reply object as JSON")
        .action(async (id: string, opts: { baseUrl?: string; project?: string; use?: boolean; json?: boolean }) => {
            const here = hereLoader();
            const project = opts.project ?? here.project;
            const loaded = await here.load({ project });
            const saved = savedAddressOf(connectorConfigOf(loaded.rules.layers, id).config?.settings);
            const baseUrl = opts.baseUrl ?? saved;

            if (baseUrl === undefined) {
                emit(
                    failReply("connector api", [
                        errorDiagnostic(
                            "NO_ADDRESS",
                            `No address is saved for ${id} in ${project}. Give one: ${toolCommand("work connector api", id, "--base-url", "https://tracker.example")}`
                        ),
                    ]),
                    savedFormatter,
                    opts,
                    cliDoor
                );
                return;
            }

            // Enter keeps a token only when the vault has one for this address; another host has its own.
            const token = await readToken(await hasApiToken(id, baseUrl));
            emit(
                await saveApiDoor({
                    connector: id,
                    project,
                    baseUrl,
                    use: opts.use === true,
                    ...(token !== undefined ? { token } : {}),
                }),
                savedFormatter,
                opts,
                cliDoor
            );
        });

    connector
        .command("check")
        .description(
            "Read a connector's settings for a project and make one read of the outside system; it changes nothing"
        )
        .argument("<connector>", "the connector's id, e.g. tracker")
        .option("--project <name>", "the project to check (default: the project here)")
        .option("--json", "print the reply object as JSON")
        .action(async (id: string, opts: { project?: string; json?: boolean }) => {
            const here = hereLoader();
            emit(
                await checkConnector({ connector: id, project: opts.project ?? here.project, loadRules: here.load }),
                checkFormatter,
                opts,
                cliDoor
            );
        });
}
