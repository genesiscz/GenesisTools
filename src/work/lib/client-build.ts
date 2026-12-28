/**
 * The web client as static files. `client` is the build of its own that any host can serve
 * (`tools work client build`); `loopback` is the page of this Mac's dashboard, whose own server answers `/api/work`.
 */
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { WORK_CLIENT_MODE, type WORK_LOOPBACK_MODE } from "@app/work/ui/lib/connection";
import { resolveViteEntry } from "@genesiscz/utils/DashboardApp";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { logger } from "@genesiscz/utils/logger";
import { PROJECT_ROOT } from "@genesiscz/utils/paths";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";

const UI_DIR = resolve(moduleDir(import.meta), "..", "ui");
const CONFIG_PATH = resolve(UI_DIR, "vite.config.ts");
/** Where the config's client build writes the browser half (`build.outDir` of `src/work/ui/vite.config.ts`). */
const BUILT_CLIENT_DIR = resolve(UI_DIR, "dist", "client");
/** A cold build takes about 10 s on this Mac; a build still running after this is stuck. */
const BUILD_DEADLINE_MS = 5 * 60_000;
const SHOWN_OUTPUT_CHARS = 4000;

export interface ClientBuild {
    mode?: typeof WORK_CLIENT_MODE | typeof WORK_LOOPBACK_MODE;
    /** The name of this build; the page compares it with the one its server names (`lib/live.ts`). */
    build?: string;
}

/** Builds the client into the config's own folder, then copies the browser half to `outDir`. */
export async function buildWorkClient(outDir: string, options: ClientBuild = {}): Promise<{ outDir: string }> {
    // Two builds in one checkout write the same folder (the prerender server reads the config again and ignores an
    // --outDir), so the second waits for the first, and each copies its own finished build.
    return withFileLock(resolve(UI_DIR, "dist", ".client-build.lock"), () => buildLocked(resolve(outDir), options), {
        timeoutMs: BUILD_DEADLINE_MS + 30_000,
    });
}

async function buildLocked(target: string, options: ClientBuild): Promise<{ outDir: string }> {
    mkdirSync(resolve(UI_DIR, "dist"), { recursive: true });
    const mode = options.mode ?? WORK_CLIENT_MODE;
    const child = Bun.spawn(["bun", "--bun", resolveViteEntry(), "build", "-c", CONFIG_PATH, "--mode", mode], {
        cwd: PROJECT_ROOT,
        stdout: "pipe",
        stderr: "pipe",
        timeout: BUILD_DEADLINE_MS,
        // Vite keeps a NODE_ENV the shell exports, and "development" would ship React's development build.
        env: {
            ...env.getProcessEnv(),
            NODE_ENV: "production",
            ...(options.build !== undefined ? { VITE_WORK_BUILD: options.build } : {}),
        },
    });
    const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);

    if (code !== 0 || !existsSync(resolve(BUILT_CLIENT_DIR, "index.html"))) {
        const output = `${stdout}${stderr}`;
        logger.debug({ code, mode, output }, "work client build failed");
        throw new Error(
            `The client build exited with code ${code} and wrote no index.html.\n${output.slice(-SHOWN_OUTPUT_CHARS)}`
        );
    }

    mkdirSync(target, { recursive: true });
    cpSync(BUILT_CLIENT_DIR, target, { recursive: true, force: true });
    return { outDir: target };
}
