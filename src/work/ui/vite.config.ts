import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { normalizePath, type Plugin } from "vite";
// Relative on purpose: config bundlers inline relative imports but externalize bare ones.
import { env } from "../../utils/env.client";
import { DASHBOARDS, resolveDashboardPort } from "../../utils/ui/dashboards";
import { browserStrictJson, createDashboardViteConfig } from "../../utils/ui/vite.base";

/**
 * `vite build --mode client`: the web client alone, a single-page shell (`index.html`) and its assets. The same
 * value as `WORK_CLIENT_MODE` of `lib/connection.ts`, which the config cannot import (it loads zod and the client).
 */
const WORK_CLIENT_MODE = "client";
/** The same shell for the dashboard of this Mac: `WORK_LOOPBACK_MODE` of `lib/connection.ts`. */
const WORK_LOOPBACK_MODE = "loopback";

/** The server routes: the dashboard's own door to the store. The web client calls a server instead. */
const SERVER_ROUTES_DIR = "routes/api";

const ROUTE_PATH = /createFileRoute\("([\w/$.-]+)"\)/;

/**
 * Gives each server route of the client build an empty route of the same path. The route tree stays as it is, and the
 * server that draws the shell loads no work library (bun:sqlite, the vault, the tools it calls).
 */
function withoutServerRoutes(dir: string): Plugin {
    const prefix = `${normalizePath(dir)}/`;

    return {
        name: "work-client-without-server-routes",
        enforce: "pre",
        load(id) {
            const file = normalizePath(id.split("?")[0]);

            if (!file.startsWith(prefix)) {
                return null;
            }

            const path = ROUTE_PATH.exec(readFileSync(file, "utf8"))?.[1];

            if (path === undefined) {
                throw new Error(`work client build: no createFileRoute path in ${file}`);
            }

            return `import { createFileRoute } from "@tanstack/react-router";\nexport const Route = createFileRoute("${path}")({});\n`;
        },
    };
}

/** Any other mode is the dev server (`tools work dashboard dev`), with the server route in Vite's own process. */
export default ({ mode }: { mode: string }) => {
    const client = mode === WORK_CLIENT_MODE || mode === WORK_LOOPBACK_MODE;

    return createDashboardViteConfig({
        root: __dirname,
        port: resolveDashboardPort(env.work.getUiPort(), DASHBOARDS.work.port),
        // The pages parse only plain JSON: comment-json and its esprima parser stay out of the browser bundle.
        plugins: [browserStrictJson(), ...(client ? [withoutServerRoutes(resolve(__dirname, SERVER_ROUTES_DIR))] : [])],
        // Loopback only. The dashboard reads and writes the whole work store with no authentication, and a write is
        // recorded as the owner's.
        host: DASHBOARDS.work.bindHost ?? "127.0.0.1",
        aliases: {
            "@app": resolve(__dirname, "../.."),
        },
        // The API route loads the work library (bun:sqlite and the tools it calls). The client dependency scan stops there.
        serverOnlyDirs: [SERVER_ROUTES_DIR],
        // A production build serves the work library from source: its registries load sibling modules by name. The
        // client build has no work library on its server and bundles it whole: a shell drawn with a second copy of a
        // module (the bundled one beside the one loaded from source) misses the React context of the first.
        ssrRepoModulesFromSource: !client,
        // Vite's own default, written out as an absolute path: the client build draws its shell in a preview server
        // that loads this config again and reads a relative path from the working folder, not from this folder.
        overrides: { build: { outDir: resolve(__dirname, "dist") } },
        tanstackStartOptions: {
            srcDirectory: ".",
            ...(client ? { spa: { enabled: true, prerender: { outputPath: "/index", crawlLinks: false } } } : {}),
        },
    });
};
