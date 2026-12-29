import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { isInTemporaryFolder } from "@genesiscz/utils/fs/temp-folder";
import { isTestProcess } from "@genesiscz/utils/test-process";

const PASS_SCRIPT = path.join(moduleDir(import.meta), "..", "compress", "daily-pass.ts");

/**
 * Claims today's daily pass for a log folder: an exclusive create of `.daily-compress-<today>`, so of several processes
 * starting together exactly one wins, and the common case (claimed already) costs one `existsSync`.
 */
export function claimDailyPass(logDir: string, today: string): boolean {
    const claim = path.join(logDir, `.daily-compress-${today}`);

    if (fs.existsSync(claim)) {
        return false;
    }

    try {
        fs.closeSync(fs.openSync(claim, "wx"));
        return true;
    } catch {
        // EEXIST: another process claimed today first. Anything else: no pass today; logging stays unaffected.
        return false;
    }
}

/**
 * Starts the daily pass (old day logs and ai-proxy transcripts become `.zst`, then the agents object store is packed
 * and trimmed) at most once per day per log folder, in a detached low-priority process, so no command waits on it.
 * Called when the logger opens a day's file. Never in tests, never without Bun, never with
 * `GENESIS_TOOLS_NO_DAILY_COMPRESS=1`, and never for a log folder in a temporary folder. Such a home is a sandbox: the pass
 * wrote a disk reserve into it and started a metrics service, whose program file was deleted with the home while macOS
 * still checked it. That crashed syspolicyd, and no program started on the whole Mac for 151 s (2026-12-29).
 * Returns whether it started the pass.
 */
export function startDailyCompressionOnce(logDir: string, today: string): boolean {
    if (
        !process.versions.bun ||
        isTestProcess() ||
        isInTemporaryFolder(logDir) ||
        env.log.isDailyCompressionDisabled()
    ) {
        return false;
    }

    if (!claimDailyPass(logDir, today)) {
        return false;
    }

    try {
        const child = spawn(process.execPath, [PASS_SCRIPT, logDir], { detached: true, stdio: "ignore" });
        child.on("error", (err) => process.stderr.write(`[logger] the daily compression pass did not start: ${err}\n`));
        child.unref();
        return true;
    } catch (err) {
        process.stderr.write(`[logger] the daily compression pass did not start: ${err}\n`);
        return false;
    }
}
