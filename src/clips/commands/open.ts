import { faceReadiness, openFace } from "@app/macos/lib/permissions/part-readiness";
import { partForFace } from "@app/macos/lib/permissions/parts";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { genesisToolsSourceRoot } from "@genesiscz/utils/genesis-tools/service/clients";
import { logger, out } from "@genesiscz/utils/logger";
import { genesisAppBundlePath } from "@genesiscz/utils/macos/genesis-app";
import { passStartGate, releaseStartGate } from "@genesiscz/utils/process/start-gate";
import { type Command, Option } from "commander";

const { log } = logger.scoped("clips-service");
const FACE = "--clips";

/** Why the installed app cannot show the window, or null when it can. Nothing is built here. */
function windowBlocker(): string | null {
    if (!partForFace(FACE)) {
        return "This checkout's GenesisTools.app has no Clips window yet (no part declares the face --clips).";
    }

    const readiness = faceReadiness(FACE, { build: "refuse", stale: "accept" });
    return readiness.ready ? null : readiness.sentence;
}

export async function openWindow(): Promise<void> {
    const blocker = windowBlocker();

    if (blocker) {
        out.log.error(blocker);
        process.exitCode = 1;
        return;
    }

    const { launchClipsService } = await import("../lib/service/service");
    const launch = await launchClipsService();

    if (launch.status === "failed") {
        out.log.error(launch.reason);
        process.exitCode = 1;
        return;
    }

    openFace(["-n", genesisAppBundlePath(), "--args", FACE]);
}

async function serve(flags: { startGate?: string }): Promise<void> {
    if (flags.startGate && (await passStartGate(flags.startGate)).status === "cancelled") {
        return;
    }

    try {
        const { startClipsService } = await import("../lib/service/service");
        await withInterrupt(
            async (signal) => {
                const start = await startClipsService({ sourceRoot: genesisToolsSourceRoot(), ownsProcess: true });

                if (start.status === "running") {
                    out.printlnErr(`A clips service runs already (pid ${start.entry.pid}, ${start.entry.socket})`);
                    return;
                }

                const { service } = start;
                const stop = (): void => service.stop("signal");
                signal.addEventListener("abort", stop, { once: true });

                if (signal.aborted) {
                    stop();
                }

                process.once("exit", () => service.stop("exit"));
                out.printlnErr(`clips service listening on ${service.entry.socket} (pid ${process.pid})`);
                log.info({ reason: await service.stopped }, "clips service process exiting");
            },
            { handleTermination: true }
        );
    } finally {
        if (flags.startGate) {
            releaseStartGate(flags.startGate);
        }
    }

    // The logger and watchers may keep the loop alive; the service is done.
    process.exit(0);
}

export function registerOpenCommands(program: Command): void {
    program.command("open").description("open the Clips window of the installed GenesisTools.app").action(openWindow);

    program
        .command("serve")
        .description("run the service the Clips window talks to (the window starts it; exits after 10 minutes unused)")
        .addOption(new Option("--start-gate <path>", "the start gate of a detached start").hideHelp())
        .action(serve);
}
