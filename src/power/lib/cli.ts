import { logger } from "@genesiscz/utils/logger";
import { gateInfo, type RunnableGateId } from "@genesiscz/utils/power";
import type { Parsed } from "./args";

const { out } = logger.scoped("power");

export function fail(message: string): void {
    out.log.error(message);
    process.exitCode = 1;
}

export function unwrap<T>(parsed: Parsed<T>): T | null {
    if (!parsed.ok) {
        fail(parsed.message);
        return null;
    }

    return parsed.value;
}

/** A gate id the CLI door may enforce: a known member of a closed family, or any job. Daemon gates are the daemon's. */
export function isRunnableGate(id: string): id is RunnableGateId {
    const info = gateInfo(id);
    return info !== null && info.ungated === null && info.family !== "daemon";
}
