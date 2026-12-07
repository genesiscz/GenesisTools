/**
 * Public API for the DashboardApp factory.
 *
 * Usage from a tool:
 *
 *   import { defineDashboardApp } from "@genesiscz/utils/DashboardApp";
 *
 *   const app = defineDashboardApp({
 *       type: "ui",
 *       key: "clarity",
 *       commandName: "ui",
 *       description: "Launch the Clarity dashboard",
 *       spawn: { cmd: buildViteDevCmd({ configPath, strictPort: true }), cwd: PROJECT_ROOT },
 *   // Or front-proxy dashboards: buildDashboardUiServerCmd({ serverScript, mode: "preview" })
 *   // and implement __ui-server with runDashboardPreviewUiServer() from ./preview
 *       bindHost: "127.0.0.1", // default; "0.0.0.0" for LAN/tunnel (dev-dashboard is the one case);
 *                              // ~/.genesis-tools/dashboards/<key>.config.json `bindHost` overrides it per machine
 *       readiness: { kind: "http" },
 *       openBrowser: { enabled: true },
 *       launchd: { available: true },
 *   });
 *
 *   parentCommand.addCommand(app.commanderCommand);
 *
 * See the DashboardApp design notes in the repo docs for the full design.
 */
import { env } from "@genesiscz/utils/env";
import { DASHBOARDS, type DashboardEntry, resolveDashboardPort } from "@genesiscz/utils/ui/dashboards";
import { buildCommanderCommand } from "./commander";
import {
    attach as attachLifecycle,
    buildLifecycleContext,
    dev as devLifecycle,
    down as downLifecycle,
    install as installLifecycle,
    logs as logsLifecycle,
    openDashboard as openDashboardLifecycle,
    restart as restartLifecycle,
    status as statusLifecycle,
    uninstall as uninstallLifecycle,
    up as upLifecycle,
} from "./lifecycle";
import { logFilePath, pidFilePath } from "./pidFile";
import type {
    AttachOptions,
    DashboardApp,
    DashboardAppConfig,
    DownOptions,
    DownResult,
    InstallOptions,
    OpenOptions,
    StatusResult,
    UpOptions,
    UpResult,
} from "./types";

export type { OpenDashboardAccessOpts, PresentDashboardAccessOpts } from "./access";
export {
    DashboardNotReadyError,
    defaultLanDashboardUrl,
    defaultLocalDashboardUrl,
    openDashboardAccess,
    presentDashboardAccess,
    resolveDashboardAccessPresentation,
    resolveDashboardBindHost,
    resolveDashboardBrowserUrl,
} from "./access";
export { dashboardUrlWithQuery } from "./lifecycle";
export { staticBuildDir } from "./pidFile";
export type {
    DashboardPreviewPublicProxy,
    DashboardPreviewUiOptions,
    PreviewServerWatchGlobsOptions,
} from "./preview";
export {
    buildPreviewServerWatchGlobs,
    openBrowserWhenDashboardEnv,
    runDashboardPreviewUiServer,
    watchPreviewServerFiles,
} from "./preview";
export type { StopUiServerOptions } from "./stopUiServerOnPort";
export { stopUiServerOnPort } from "./stopUiServerOnPort";
export type {
    AttachOptions,
    DashboardAccessConfig,
    DashboardApp,
    DashboardAppConfig,
    DashboardAppType,
    DashboardBindHost,
    DashboardDependency,
    DashboardOpenConfig,
    DashboardQrOption,
    DependencyPolicy,
    DependencyStatus,
    DownOptions,
    DownResult,
    InstallOptions,
    PreflightWarning,
    ReadinessProbe,
    StatusResult,
    UpOptions,
    UpResult,
} from "./types";
export type { DashboardUiServeMode, DashboardUiServerCmdOptions, ViteDevCmdOptions } from "./viteSpawn";
export {
    buildDashboardUiServerCmd,
    buildViteDevCmd,
    DEFAULT_BIND_HOST,
    resolveViteEntry,
} from "./viteSpawn";

function resolvePort(config: DashboardAppConfig): number {
    if (typeof config.port === "number") {
        return config.port;
    }
    if (config.type === "ui") {
        const entry = (DASHBOARDS as Record<string, DashboardEntry | undefined>)[config.key];
        if (entry) {
            // The override variable moves the server (its vite config reads it), so the port check, status and
            // down must look at the same port, or a second dashboard reads the live one as a conflict.
            const variable = entry.portOverride?.env;
            return variable ? resolveDashboardPort(env.getProcessEnv()[variable], entry.port) : entry.port;
        }
    }
    throw new Error(
        `DashboardApp "${config.key}": no port resolved. Pass \`port\` explicitly or register the key in src/utils/ui/dashboards.ts.`
    );
}

export function defineDashboardApp(config: DashboardAppConfig): DashboardApp {
    const port = resolvePort(config);
    const ctx = buildLifecycleContext(config, port);
    const commanderCommand = buildCommanderCommand({ config, ctx });

    const app: DashboardApp = {
        config: Object.freeze({ ...config }),
        port,
        pidFile: pidFilePath(config.key),
        logFile: logFilePath(config.key),
        commanderCommand,
        up(opts?: UpOptions): Promise<UpResult> {
            return upLifecycle(ctx, opts);
        },
        down(opts?: DownOptions): Promise<DownResult> {
            return downLifecycle(ctx, opts);
        },
        restart(opts?: UpOptions): Promise<UpResult> {
            return restartLifecycle(ctx, opts);
        },
        dev(opts?: UpOptions): Promise<never> {
            return devLifecycle(ctx, opts);
        },
        status(): Promise<StatusResult> {
            return statusLifecycle(ctx);
        },
        attach(opts?: AttachOptions): Promise<void> {
            return attachLifecycle(ctx, opts);
        },
        logs(opts?: { lines?: number }): Promise<void> {
            return logsLifecycle(ctx, opts);
        },
        async install(opts?: InstallOptions): Promise<void> {
            await installLifecycle(ctx, opts);
        },
        async uninstall(): Promise<void> {
            await uninstallLifecycle(ctx);
        },
        open(opts?: OpenOptions): Promise<void> {
            return openDashboardLifecycle(ctx, opts);
        },
    };

    return app;
}
