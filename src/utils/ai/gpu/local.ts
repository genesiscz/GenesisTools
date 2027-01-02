import { type DeploymentFile, isAwake, monthUsd, readDeployment } from "./deployments";
import type { GpuLocalState } from "./local-states";
import { GPU_MODELS, type GpuModelId } from "./models";
import { requestMostUsd, usualStartSec, usualWakeUsd, wakeMostUsd, wakeWords } from "./money";
import type { GpuCompany } from "./types";

/**
 * What this Mac knows about a rented GPU, for a window. Only its own files are read: nothing is asked of the company or of
 * the server, so a window that draws this never wakes a GPU.
 */

export interface GpuLocal {
    state: GpuLocalState;
    words: string;
    /** This Mac's own count of this month. */
    usedUsd: number | null;
    limitUsd: number | null;
    wake: { sec: number; usd: number } | null;
    awakeUntil: string | null;
    idleSec: number | null;
}

const clock = (at: Date): string => at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

const used = (usedUsd: number, file: DeploymentFile): string =>
    `$${usedUsd.toFixed(2)} of $${file.monthLimitUsd.toFixed(2)} used this month.`;

export function gpuLocal({
    model,
    company,
    starting = null,
    now = new Date(),
}: {
    model: GpuModelId;
    /** Null: its account cannot be read. */
    company: GpuCompany | null;
    /** The words of a start that runs now, or null. */
    starting?: string | null;
    now?: Date;
}): GpuLocal {
    const file = readDeployment(model);

    if (!file || !company) {
        const words = file ? "Not set up: its account cannot be read." : "Not set up.";
        const none = { usedUsd: null, limitUsd: null, wake: null, awakeUntil: null, idleSec: null };
        return { state: "not-set-up", words, ...none };
    }

    const spec = GPU_MODELS[model];
    const usdPerSec = company.usdPerSec(spec.machine);
    const usedUsd = monthUsd(file, now);
    const awake = isAwake(file, now);
    const wake = { sec: usualStartSec(file, spec), usd: usualWakeUsd(file, spec, usdPerSec) };
    const known = { usedUsd, limitUsd: file.monthLimitUsd, wake, idleSec: file.idleSec, awakeUntil: null };

    if (starting !== null) {
        return { ...known, state: "starts", words: starting };
    }

    // The same sum as the door refuses with: see `open.ts`.
    const most = (awake ? requestMostUsd : wakeMostUsd)(spec, file.idleSec, usdPerSec);

    if (usedUsd + most > file.monthLimitUsd) {
        return { ...known, state: "limit", words: `At its limit. ${used(usedUsd, file)}` };
    }

    if (awake && file.awake) {
        const until = new Date(Date.parse(file.awake.lastUse) + file.idleSec * 1000);
        const words = `Awake until ${clock(until)}. ${used(usedUsd, file)}`;
        return { ...known, state: "awake", words, awakeUntil: until.toISOString() };
    }

    return { ...known, state: "asleep", words: `Asleep. Wakes in ${wakeWords(wake)}. ${used(usedUsd, file)}` };
}
