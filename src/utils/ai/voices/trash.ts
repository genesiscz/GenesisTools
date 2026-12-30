import { existsSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import {
    defaultRuleContext,
    kickDrainer,
    loadRmConfig,
    moveToTrash,
    resolveTarget,
    rmCallerFromRuntime,
} from "@genesiscz/utils/rm";

/** Our own files of voices and models go to the trash of `tools rm`, so a mistake can be undone for a while. */
export function trashVoiceFiles(paths: readonly string[], rule: string): void {
    const there = paths.filter((path) => existsSync(path));

    if (there.length === 0) {
        return;
    }

    const config = loadRmConfig();
    const caller = rmCallerFromRuntime();
    const { cwd } = defaultRuleContext(config, caller, process.cwd());
    const targets = there.map((path) => ({ target: resolveTarget(path, cwd), rule }));
    const batch = moveToTrash(targets, { config, caller, graceMinutes: config.grace.otherMinutes });
    kickDrainer(config);
    logger.debug({ rule, batch: batch?.id, count: there.length }, "[voices] files moved to the trash");
}
