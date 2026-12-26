/**
 * Durable supervision for the local MCP gateway.
 *
 * `ensureGatewayUp` starts an in-process, unref'd listener that dies with the CLI that
 * started it. That is correct for a one-shot command and useless for a harness: every
 * `auth login` printed "logged in" and left no gateway a second later, so the next
 * Claude Code session opened with every gateway-backed server in ConnectionRefused.
 * Observed twice on 2026-09-16.
 *
 * A launchd agent is the supervisor: KeepAlive restarts the gateway when it dies, and
 * RunAtLoad brings it back after a reboot. The gateway re-reads the unified config on
 * every request, so a config change needs no restart here and no reconnect in a harness
 * that is already connected.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DETACHED_ENV } from "@genesiscz/utils/cli/detached";
import { logger } from "@genesiscz/utils/logger";
import {
    installLaunchd,
    isLaunchdInstalled,
    type LaunchdInstallOptions,
    plistPath,
    startLaunchd,
    uninstallLaunchd,
} from "@genesiscz/utils/process/launchd-agent";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { gatewayHealth } from "./health.ts";
export const GATEWAY_LAUNCHD_LABEL = "com.genesis-tools.mcp-gateway";

export function gatewayLogFile(): string {
    return genesisToolsDir("logs", "mcp-gateway.log");
}

export function gatewayPlistPath(): string {
    return plistPath(GATEWAY_LAUNCHD_LABEL);
}

export function isGatewayServiceInstalled(): boolean {
    return isLaunchdInstalled(GATEWAY_LAUNCHD_LABEL);
}

/** This checkout's root, found by walking up until `tools` and `package.json` both exist. */
export function gatewayRepoRoot(): string {
    let dir = resolve(import.meta.dir);

    for (let hop = 0; hop < 12; hop++) {
        if (existsSync(join(dir, "package.json")) && existsSync(join(dir, "tools"))) {
            return dir;
        }

        const parent = dirname(dir);

        if (parent === dir) {
            break;
        }

        dir = parent;
    }

    throw new Error(`could not find the GenesisTools repo root from ${import.meta.dir}`);
}

/**
 * `bun` is named explicitly, and the entrypoint is an absolute path into this checkout.
 *
 * Neither is decoration. A launchd agent gets no login shell, so its PATH holds only what
 * the plist sets, and `~/.bun/bin` is not in it: launching the `tools` script directly let
 * its `#!/usr/bin/env bun` shebang fail with `env: bun: No such file or directory`, and the
 * job died with exit 127 on every KeepAlive respawn. Observed 2026-09-16 16:16.
 * `resolveCommandForLaunchd` turns the bare `bun` into an absolute path and then puts its
 * directory on the agent's PATH.
 */
function gatewayCommand(): string[] {
    return ["bun", join(gatewayRepoRoot(), "tools"), "mcp-manager", "gateway", "start", "--supervised"];
}

/**
 * The agent's environment marks the run as detached on purpose (`DETACHED_ENV`).
 *
 * The command goes through the `tools` wrapper, and launchd is that wrapper's parent, so its
 * ppid is 1 from the first moment. Without the marker the wrapper takes that for "the shell
 * that started me died" and its orphan watchdog stops the gateway about 2 s after it starts
 * listening. The gateway exits 0, KeepAlive brings it back 10 s later, and `/health` is down
 * nearly all the time: every harness sees ConnectionRefused. Observed 2026-10-25 (#565).
 */
export function gatewayServiceEnv(): Record<string, string> {
    return { [DETACHED_ENV]: "1" };
}

/**
 * `Interactive`, because an agent waits for every call. launchd runs a job without a ProcessType at priority 20 and
 * a shell at 31, and each child of the gateway inherits it: on a loaded Mac (load 320, 16 cores) the same type check
 * took 2.9 to 18.0 s from such a job and 0.1 to 0.4 s from an Interactive one, started together (2026-12-22).
 */
export function gatewayLaunchdOptions(): LaunchdInstallOptions {
    return {
        label: GATEWAY_LAUNCHD_LABEL,
        command: gatewayCommand(),
        cwd: gatewayRepoRoot(),
        env: gatewayServiceEnv(),
        logFile: gatewayLogFile(),
        processType: "Interactive",
    };
}

export async function installGatewayService(): Promise<void> {
    await installLaunchd(gatewayLaunchdOptions());
}

export async function uninstallGatewayService(): Promise<void> {
    await uninstallLaunchd(GATEWAY_LAUNCHD_LABEL);
}

/**
 * Wait for the gateway to answer its own health probe.
 *
 * `launchctl kickstart` returns as soon as launchd has spawned the job, which is well
 * before Bun has parsed the tool and bound the port. Reporting "up" on the kickstart's
 * exit code alone is the same false green as trusting a stale listener.
 */
export async function waitForGatewayHealth(
    listen: { host: string; port: number },
    opts: { timeoutMs?: number; intervalMs?: number } = {}
): Promise<"ok" | "stranger" | "down"> {
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const intervalMs = opts.intervalMs ?? 300;
    const deadline = Date.now() + timeoutMs;
    let last: "ok" | "stranger" | "down" = "down";

    while (Date.now() < deadline) {
        last = await gatewayHealth(listen.host, listen.port);

        if (last === "ok" || last === "stranger") {
            return last;
        }

        await Bun.sleep(intervalMs);
    }

    logger.warn({ listen, timeoutMs }, "gateway did not become healthy before the deadline");

    return last;
}

/**
 * Bring the launchd-managed gateway up. Returns false when no agent is installed, or
 * when the agent is installed but `/health` is not ok. Callers that see an installed
 * agent must not bind an in-process listener on the same port.
 */
export async function startGatewayService(listen: { host: string; port: number }): Promise<boolean> {
    if (!isGatewayServiceInstalled()) {
        return false;
    }

    await startLaunchd(GATEWAY_LAUNCHD_LABEL);
    const health = await waitForGatewayHealth(listen);

    if (health !== "ok") {
        logger.warn({ health, label: GATEWAY_LAUNCHD_LABEL }, "launchd gateway agent did not answer /health");
    }

    return health === "ok";
}
