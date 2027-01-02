import { faceReadiness, openFace } from "@app/macos/lib/permissions/part-readiness";
import { partForFace } from "@app/macos/lib/permissions/parts";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { genesisToolsSourceRoot } from "@genesiscz/utils/genesis-tools/service/clients";
import { logger, out } from "@genesiscz/utils/logger";
import { genesisAppBundlePath } from "@genesiscz/utils/macos/genesis-app";
import { passStartGate, releaseStartGate } from "@genesiscz/utils/process/start-gate";
import { type Command, Option } from "commander";
import { openFor } from "../api";
import { READOUT } from "../name";
import { saveAnalysis } from "../store";

const { log } = logger.scoped("readout-service");

/** Why the installed app cannot show the window, or null when it can. Nothing is built here. */
function windowBlocker(): string | null {
    if (!partForFace(READOUT.face)) {
        return `This checkout's GenesisTools.app has no ${READOUT.title} window yet (no part declares the face ${READOUT.face}).`;
    }

    const readiness = faceReadiness(READOUT.face, { build: "refuse", stale: "accept" });
    return readiness.ready ? null : readiness.sentence;
}

async function openWindow(target: string | undefined): Promise<void> {
    const blocker = windowBlocker();

    if (blocker) {
        out.log.error(blocker);
        process.exitCode = 1;
        return;
    }

    // A movie that nobody measured gets its analysis here, so a wrong path fails in the terminal and not in the window.
    const analysis = target === undefined ? null : await openFor({ target });

    if (analysis) {
        saveAnalysis(analysis);
    }

    const { launchReadoutService } = await import("../service/service");
    const launch = await launchReadoutService();

    if (launch.status === "failed") {
        out.log.error(launch.reason);
        process.exitCode = 1;
        return;
    }

    openFace(["-n", genesisAppBundlePath(), "--args", READOUT.face, ...(analysis ? ["--analysis", analysis.id] : [])]);
}

async function serve({ startGate }: { startGate?: string }): Promise<void> {
    if (startGate && (await passStartGate(startGate)).status === "cancelled") {
        return;
    }

    try {
        const { startReadoutService } = await import("../service/service");
        await withInterrupt(
            async (signal) => {
                const start = await startReadoutService({ sourceRoot: genesisToolsSourceRoot() });

                if (start.status === "running") {
                    out.printlnErr(`A readout service runs already (pid ${start.entry.pid}, ${start.entry.socket})`);
                    return;
                }

                const { service } = start;
                const stop = (): void => service.stop("signal");
                signal.addEventListener("abort", stop, { once: true });

                if (signal.aborted) {
                    stop();
                }

                process.once("exit", () => service.stop("exit"));
                out.printlnErr(`readout service listening on ${service.entry.socket} (pid ${process.pid})`);
                log.info({ reason: await service.stopped }, "readout service process exiting");
            },
            { handleTermination: true }
        );
    } finally {
        if (startGate) {
            releaseStartGate(startGate);
        }
    }

    // The logger and the watcher may keep the loop alive; the service is done.
    process.exit(0);
}

export function registerWindowCommands(program: Command): void {
    program
        .command("open [target]")
        .description("open the window: a video, an analysis, or the newest one")
        .action(openWindow);
    program
        .command("serve")
        .description("run the service that the window talks to (the window starts it; it ends after 10 minutes unused)")
        .addOption(new Option("--start-gate <path>", "the start gate of a detached start").hideHelp())
        .action(serve);
}
