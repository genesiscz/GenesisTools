/**
 * `tools work client build --out <dir>`: the web client as static files (`index.html` and its assets), to put on any
 * host. `work-client.json` beside `index.html` names its work server; with no file the page's own origin is the server.
 */
import { buildWorkClient } from "@app/work/lib/client-build";
import { logger, out } from "@genesiscz/utils/logger";
import type { Command } from "commander";

export function registerClientCommand(program: Command): void {
    const client = program.command("client").description("The web client of a work server, as a build of its own");

    client
        .command("build")
        .description("Write the web client (index.html and its assets) into a folder, for any static host")
        .requiredOption("--out <dir>", "the folder to write; work-client.json in it names the server")
        .action(async (options: { out: string }) => {
            try {
                const built = await buildWorkClient(options.out);
                out.println(`Wrote the web client to ${built.outDir}`);
            } catch (error) {
                logger.error({ err: error }, "work client build failed");
                process.exitCode = 1;
            }
        });
}
