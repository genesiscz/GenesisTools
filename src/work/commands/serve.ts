/**
 * `tools work serve`: runs this home's work store as a server for people (`lib/server/serve.ts`). The flags are saved
 * into `work/server/config.json`, so the home is a server host for every door and the next start needs none.
 * `tools work serve proxy caddy` prints a Caddy site that puts the server behind https.
 */
import { resolve } from "node:path";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { logger, out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import {
    defaultWorkServerConfig,
    publicUrlOf,
    readWorkServerConfig,
    type WorkServerConfig,
    writeWorkServerConfig,
} from "../lib/server/config";
import { startWorkServer, type WorkServer } from "../lib/server/serve";

interface ServeFlags {
    publicUrl?: string;
    host?: string;
    port?: string;
    client?: string;
}

const LOOPBACK_HOST = /^(?:localhost|\[::1\]|127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

function savedConfig(): WorkServerConfig {
    return readWorkServerConfig() ?? defaultWorkServerConfig();
}

/** The saved config with the flags of this start over it. */
function configWith(flags: ServeFlags): WorkServerConfig {
    const config = savedConfig();
    const port = flags.port === undefined ? config.listen.port : Number(flags.port);

    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
        throw new Error(`--port must be a port number, not "${flags.port}".`);
    }

    if (flags.publicUrl !== undefined) {
        const url = new URL(flags.publicUrl);

        if (url.protocol !== "https:" && url.protocol !== "http:") {
            throw new Error(`--public-url must be an http or https address, not "${flags.publicUrl}".`);
        }
    }

    return {
        ...config,
        listen: { host: flags.host ?? config.listen.host, port },
        ...(flags.publicUrl !== undefined ? { publicUrl: flags.publicUrl.replace(/\/+$/, "") } : {}),
        ...(flags.client !== undefined ? { client: { dir: resolve(flags.client) } } : {}),
    };
}

/** A sentence for a public address no browser can sign in at, else null. */
function addressWarning(url: string): string | null {
    const parsed = new URL(url);

    if (parsed.protocol === "https:" || LOOPBACK_HOST.test(parsed.hostname)) {
        return null;
    }

    return `${url} is plain http on another host: browsers will not keep the sign-in cookie and passkeys need https. Put the server behind an https proxy (serve proxy caddy).`;
}

async function serve(flags: ServeFlags): Promise<void> {
    const config = configWith(flags);
    writeWorkServerConfig(config);
    const started = await startWorkServer(config);
    out.println(`Work server at ${started.url}`);
    const warning = addressWarning(started.url);

    if (warning !== null) {
        out.printlnErr(warning);
    }

    if (started.firstAdminCode !== null) {
        out.println(
            `No admin has signed in yet. Join as the first admin within ${config.identity.providers.invite.ttlMinutes} minutes with this code: ${started.firstAdminCode}`
        );
    }

    await holdUntilStopped(started);
    process.exit();
}

/**
 * Keeps the server until Ctrl-C or SIGTERM, then stops it. The interrupt handler stays while the server stops, so the
 * copy of the Ctrl-C that the launcher forwards never ends the process in the middle of the cleanup.
 */
export async function holdUntilStopped(server: Pick<WorkServer, "stop">): Promise<void> {
    await withInterrupt(
        async (signal) => {
            await new Promise<void>((resolve) => {
                if (signal.aborted) {
                    resolve();
                    return;
                }

                signal.addEventListener("abort", () => resolve(), { once: true });
            });
            await server.stop();
        },
        { handleTermination: true }
    );
}

/** A Caddy site for the public address, proxying to the listen address; a sentence when there is none to write. */
export function caddySite(config: WorkServerConfig): { site: string } | { problem: string } {
    if (config.publicUrl === "") {
        return { problem: "No public address is saved. Start the server once with --public-url https://<host> first." };
    }

    if (config.listen.port === 0) {
        return { problem: "The saved port is 0, a new free one at each start. Start once with --port <n> first." };
    }

    const url = new URL(publicUrlOf(config, config.listen));
    const upstreamHost =
        config.listen.host === "0.0.0.0" || config.listen.host === "::" ? "127.0.0.1" : config.listen.host;
    const upstream = upstreamHost.includes(":") && !upstreamHost.startsWith("[") ? `[${upstreamHost}]` : upstreamHost;
    const site = [
        `${url.host} {`,
        `    reverse_proxy ${upstream}:${config.listen.port}`,
        "}",
        "",
        `# Behind this proxy set "trustProxy": true in the server config, so a code's tries are counted per address.`,
    ].join("\n");
    return { site };
}

export function registerServeCommand(program: Command): void {
    const command = program
        .command("serve")
        .description("Run this home's work store as a server for people: the HTTP door, sign-in and the web client")
        .option("--public-url <url>", "the address people reach the server at (saved)")
        .option("--host <host>", "the address to listen on (saved; 127.0.0.1 by default)")
        .option("--port <n>", "the port to listen on (saved; 0 picks a free one)")
        .option("--client <dir>", "a folder of the web client build to serve (saved)")
        .action(async (flags: ServeFlags) => {
            try {
                await serve(flags);
            } catch (error) {
                logger.error({ err: error }, "work serve failed");
                process.exitCode = 1;
            }
        });

    command
        .command("proxy")
        .description("Print the config of an https proxy in front of this server")
        .command("caddy")
        .description("Print a Caddy site for the public address of this server")
        .action(() => {
            const printed = caddySite(savedConfig());

            if ("problem" in printed) {
                out.printlnErr(printed.problem);
                process.exitCode = 1;
                return;
            }

            out.println(printed.site);
        });
}
