/**
 * `tools work connector`: a connector's setup through the method table. `show`, `check` and `use` are the methods
 * `connectorShow`, `connectorCheck` and `connectorUse`; `api` deposits the token of the HTTP API way. The token
 * comes from standard input or a hidden prompt, never from a flag, so it reaches no shell history and no log.
 */
import { isInteractive } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { defineFormatter, emit } from "@genesiscz/utils/output/formatter";
import { errorDiagnostic, failReply, type Reply } from "@genesiscz/utils/output/reply";
import * as p from "@genesiscz/utils/prompts/p";
import { workMethods } from "@genesiscz/utils/work/api";
import { workFormatters } from "@genesiscz/utils/work/formatters";
import type { Command } from "commander";
import type { ZodType } from "zod";
import { actorHere } from "../adapters/actor";
import { callWorkDoor, depositWorkDoor, routeHere } from "../doors";
import { hasApiToken } from "../lib/connector-setup";
import { cliDoor } from "./emit";

interface ApiDeposited {
    connector: string;
    project: string;
    baseUrl: string;
    saved: boolean;
    use: boolean;
}

const depositFormatter = defineFormatter<ApiDeposited>({
    text: (d) => [
        d.saved ? `saved the token of ${d.connector} in the vault` : `kept the saved token of ${d.connector}`,
        `set the API door of ${d.connector} for ${d.project}: ${d.baseUrl}`,
        d.use
            ? "the API is now the way in use"
            : `the way in use did not change; ${toolCommand("work connector use", d.connector, "--project", d.project, "--way", "api")} switches to the API`,
    ],
});

/** A method's reply, its data checked against the method's own result schema. */
function typed<T>(reply: Reply<unknown>, schema: ZodType<T>): Reply<T> {
    return reply.ok ? { ...reply, data: schema.parse(reply.data) } : reply;
}

/** The token: standard input when it is piped, else a hidden prompt. An empty answer keeps the saved one. */
async function readToken(saved: boolean): Promise<string> {
    if (!isInteractive()) {
        return (await Bun.stdin.text()).trim();
    }

    const typed = await p.password({
        message: saved ? "The API token (Enter keeps the saved one)" : "The API token",
    });

    return typeof typed === "string" ? typed.trim() : "";
}

function projectOf(opts: { project?: string }): string {
    return opts.project ?? actorHere({ model: false }).project;
}

/** The address and the saved state of the token of a connector's API way, from `connectorShow`. */
function savedApiOf(settings: Record<string, unknown>): { baseUrl?: string; saved: boolean } {
    const api = settings.api;

    if (api === null || typeof api !== "object") {
        return { saved: false };
    }

    const baseUrl = "baseUrl" in api && typeof api.baseUrl === "string" ? api.baseUrl : undefined;
    const token = "token" in api ? api.token : undefined;
    const saved = token !== null && typeof token === "object" && "saved" in token && token.saved === true;
    return { ...(baseUrl !== undefined ? { baseUrl } : {}), saved };
}

export function registerConnectorCommand(program: Command): void {
    const connector = program
        .command("connector")
        .description("A connector's setup for a project: show it, check it, switch its way, and save its API token");

    connector
        .command("show")
        .description(
            "Show a connector's setup for a project: on or off, its ways, and its settings (a secret only says saved)"
        )
        .argument("<connector>", "the connector's id, e.g. tracker")
        .option("--project <name>", "the project (default: the project here)")
        .option("--store <name>", "the store to call: local, or a joined one (default: the project's)")
        .option("--json", "print the reply object as JSON")
        .action(async (id: string, opts: { project?: string; store?: string; json?: boolean }) => {
            const reply = await callWorkDoor(
                "connectorShow",
                { connector: id, project: projectOf(opts) },
                { store: opts.store }
            );
            emit(typed(reply, workMethods.connectorShow.result), workFormatters().connectorShow, opts, cliDoor);
        });

    connector
        .command("check")
        .description(
            "Make one read of the connector's outside system from the machine that runs the store; it changes nothing"
        )
        .argument("<connector>", "the connector's id, e.g. tracker")
        .option("--project <name>", "the project to check (default: the project here)")
        .option("--store <name>", "the store to call: local, or a joined one (default: the project's)")
        .option("--json", "print the reply object as JSON")
        .action(async (id: string, opts: { project?: string; store?: string; json?: boolean }) => {
            const reply = await callWorkDoor(
                "connectorCheck",
                { connector: id, project: projectOf(opts) },
                { store: opts.store }
            );
            emit(typed(reply, workMethods.connectorCheck.result), workFormatters().connectorCheck, opts, cliDoor);
        });

    connector
        .command("use")
        .description("Switch a connector's way, or turn it on or off for a project")
        .argument("<connector>", "the connector's id, e.g. tracker")
        .option("--project <name>", "the project (default: the project here)")
        .option("--way <id>", "the way to use, as connector show lists it (tracker: mcp or api)")
        .option("--on", "turn the connector on for the project")
        .option("--off", "turn the connector off for the project")
        .option("--store <name>", "the store to call: local, or a joined one (default: the project's)")
        .option("--json", "print the reply object as JSON")
        .action(
            async (
                id: string,
                opts: {
                    project?: string;
                    way?: string;
                    on?: boolean;
                    off?: boolean;
                    store?: string;
                    json?: boolean;
                }
            ) => {
                if (opts.on === true && opts.off === true) {
                    emit(
                        failReply("connectorUse", [errorDiagnostic("BAD_FLAGS", "Give --on or --off, not both.")]),
                        workFormatters().connectorUse,
                        opts,
                        cliDoor
                    );
                    return;
                }

                const enabled = opts.on === true ? true : opts.off === true ? false : undefined;
                const reply = await callWorkDoor(
                    "connectorUse",
                    {
                        connector: id,
                        project: projectOf(opts),
                        ...(opts.way !== undefined ? { way: opts.way } : {}),
                        ...(enabled !== undefined ? { enabled } : {}),
                    },
                    { store: opts.store }
                );
                emit(typed(reply, workMethods.connectorUse.result), workFormatters().connectorUse, opts, cliDoor);
            }
        );

    connector
        .command("api")
        .description(
            "Save the HTTP API door of a connector: the address, and a token that goes into the vault (piped on standard input, or typed at a hidden prompt)"
        )
        .argument("<connector>", "the connector's id, e.g. tracker")
        .option("--base-url <url>", "the address of the outside system; without it the saved address stays")
        .option("--project <name>", "the project whose section gets the door (default: the project here)")
        .option("--use", "also make the API the way in use (settings.transport)")
        .option("--store <name>", "the store to call: local, or a joined one (default: the project's)")
        .option("--json", "print the reply object as JSON")
        .action(
            async (
                id: string,
                opts: { baseUrl?: string; project?: string; use?: boolean; store?: string; json?: boolean }
            ) => {
                const project = projectOf(opts);
                const shown = typed(
                    await callWorkDoor("connectorShow", { connector: id, project }, { store: opts.store }),
                    workMethods.connectorShow.result
                );

                if (!shown.ok) {
                    emit(shown, depositFormatter, opts, cliDoor);
                    return;
                }

                const savedApi = savedApiOf(shown.data.settings);
                const baseUrl = opts.baseUrl ?? savedApi.baseUrl;

                if (baseUrl === undefined) {
                    emit(
                        failReply("connector api", [
                            errorDiagnostic(
                                "NO_ADDRESS",
                                `No address is saved for ${id} in ${project}. Give one: ${toolCommand("work connector api", id, "--base-url", "https://tracker.example")}`
                            ),
                        ]),
                        depositFormatter,
                        opts,
                        cliDoor
                    );
                    return;
                }

                const use = opts.use === true;
                // Enter keeps a token only when the vault has one for this address; another host has its own.
                // A server's vault is not this one, so there the reply of the server says whether it keeps a token.
                const local = routeHere({ store: opts.store, project }).kind === "local";
                const kept = local ? await hasApiToken(id, baseUrl) : savedApi.saved && savedApi.baseUrl === baseUrl;
                const token = await readToken(kept);
                const deposited = await depositWorkDoor(
                    { kind: "connector-api-token", connector: id, project, baseUrl, use },
                    token,
                    { store: opts.store }
                );
                emit(
                    deposited.ok
                        ? { ...deposited, data: { connector: id, project, baseUrl, saved: deposited.data.saved, use } }
                        : deposited,
                    depositFormatter,
                    opts,
                    cliDoor
                );
            }
        );
}
