/**
 * `tools work client build --out <dir>`: the web client as static files (`index.html` and its assets), to put on any
 * host. `work-client.json` beside `index.html` names its work server; with no file the page's own origin is the server.
 */
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { WORK_CLIENT_MODE } from "@app/work/ui/lib/connection";
import { resolveViteEntry } from "@genesiscz/utils/DashboardApp";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { logger, out } from "@genesiscz/utils/logger";
import { PROJECT_ROOT } from "@genesiscz/utils/paths";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import type { Command } from "commander";

const UI_DIR = resolve(moduleDir(import.meta), "..", "ui");
const CONFIG_PATH = resolve(UI_DIR, "vite.config.ts");
/** Where the config's client build writes the browser half (`build.outDir` of `src/work/ui/vite.config.ts`). */
const BUILT_CLIENT_DIR = resolve(UI_DIR, "dist", "client");
/** A cold build takes about 10 s on this Mac; a build still running after this is stuck. */
const BUILD_DEADLINE_MS = 5 * 60_000;
const SHOWN_OUTPUT_CHARS = 4000;

/** Builds the client into the config's own folder, then copies the browser half to `outDir`. */
export async function buildWorkClient(outDir: string): Promise<{ outDir: string }> {
    // Two builds in one checkout write the same folder (the prerender server reads the config again and ignores an
    // --outDir), so the second waits for the first, and each copies its own finished build.
    return withFileLock(resolve(UI_DIR, "dist", ".client-build.lock"), () => buildLocked(resolve(outDir)), {
        timeoutMs: BUILD_DEADLINE_MS + 30_000,
    });
}

async function buildLocked(target: string): Promise<{ outDir: string }> {
    mkdirSync(resolve(UI_DIR, "dist"), { recursive: true });
    const child = Bun.spawn(
        ["bun", "--bun", resolveViteEntry(), "build", "-c", CONFIG_PATH, "--mode", WORK_CLIENT_MODE],
        {
            cwd: PROJECT_ROOT,
            stdout: "pipe",
            stderr: "pipe",
            timeout: BUILD_DEADLINE_MS,
        }
    );
    const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);

    if (code !== 0 || !existsSync(resolve(BUILT_CLIENT_DIR, "index.html"))) {
        const output = `${stdout}${stderr}`;
        logger.debug({ code, output }, "work client build failed");
        throw new Error(
            `The client build exited with code ${code} and wrote no index.html.\n${output.slice(-SHOWN_OUTPUT_CHARS)}`
        );
    }

    mkdirSync(target, { recursive: true });
    cpSync(BUILT_CLIENT_DIR, target, { recursive: true, force: true });
    return { outDir: target };
}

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
