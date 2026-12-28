/**
 * The dashboard door. The web UI calls the method table that the CLI calls, through `lib/server/http.ts`, from the
 * dashboard's own process. There is no daemon. `up` serves a build of the page and follows the commits of this checkout
 * (`lib/server/dashboard`); `dev` runs Vite with hot reload, for work on the page itself.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { buildViteDevCmd, defineDashboardApp } from "@genesiscz/utils/DashboardApp";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { PROJECT_ROOT } from "@genesiscz/utils/paths";
import { DASHBOARDS } from "@genesiscz/utils/ui/dashboards";
import type { Command } from "commander";

const CONFIG_PATH = resolve(moduleDir(import.meta), "..", "ui", "vite.config.ts");
const SERVER_ENTRY = resolve(moduleDir(import.meta), "..", "lib", "server", "dashboard", "main.ts");
const VITE_ENTRY = resolve(PROJECT_ROOT, "node_modules", "vite", "bin", "vite.js");

export const workDashboardApp = defineDashboardApp({
    type: "ui",
    key: "work",
    name: "Work",
    description: "Launch the work items dashboard",
    commandName: "dashboard",
    aliases: ["ui"],
    spawn: {
        cmd: ["bun", SERVER_ENTRY],
        // No `port` here: vite's CLI flag would override the config, and the config is what reads WORK_UI_PORT.
        devCmd: buildViteDevCmd({
            configPath: CONFIG_PATH,
            bindHost: DASHBOARDS.work.bindHost,
            strictPort: true,
        }),
        cwd: PROJECT_ROOT,
    },
    preflight: async () => {
        if (!existsSync(VITE_ENTRY)) {
            return {
                warnings: [
                    {
                        service: "work",
                        error: `Could not find vite at ${VITE_ENTRY}.`,
                        fix: `Run "bun install" in ${PROJECT_ROOT} first.`,
                    },
                ],
            };
        }

        if (!existsSync(CONFIG_PATH)) {
            return { warnings: [{ service: "work", error: `Vite config missing: ${CONFIG_PATH}` }] };
        }

        return { warnings: [] };
    },
    readiness: { kind: "http", path: "/", timeoutMs: 90_000 },
    openBrowser: { enabled: true },
    launchd: { available: true },
});

export function registerDashboardCommand(program: Command): void {
    program.addCommand(workDashboardApp.commanderCommand);
}
