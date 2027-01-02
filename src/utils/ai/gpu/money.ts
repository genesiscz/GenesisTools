import { type DeploymentFile, monthId, monthUsd } from "./deployments";
import type { GpuModel } from "./types";

/** The company stops it later than its idle time says: 69 to 80 s were measured for 60 s. */
export const SLEEP_LAG_SEC = 15;

/** The most that one wake and its first request can cost, with the start limit. */
export function wakeMostUsd(model: GpuModel, idleSec: number, usdPerSec: number): number {
    return (model.startSec.most + model.requestSec + idleSec + SLEEP_LAG_SEC) * usdPerSec;
}

/** The most that one request on an awake GPU and the idle time after it can add. */
export function requestMostUsd(model: GpuModel, idleSec: number, usdPerSec: number): number {
    return (model.requestSec + idleSec + SLEEP_LAG_SEC) * usdPerSec;
}

export function usualStartSec(file: Pick<DeploymentFile, "startsSec"> | null, model: GpuModel): number {
    const sorted = [...(file?.startsSec ?? [])].sort((a, b) => a - b);
    return sorted.length === 0 ? model.startSec.usual : sorted[Math.floor(sorted.length / 2)];
}

export function usualWakeUsd(
    file: Pick<DeploymentFile, "startsSec" | "idleSec">,
    model: GpuModel,
    usdPerSec: number
): number {
    return (usualStartSec(file, model) + file.idleSec + SLEEP_LAG_SEC) * usdPerSec;
}

/**
 * The count of the month after the GPU worked from `from` to `to`. It pays ahead for the idle time after `to`, and a
 * second that was paid ahead is not paid again.
 */
export function chargeAwake({
    file,
    from,
    to,
    usdPerSec,
}: {
    file: DeploymentFile;
    from: Date;
    to: Date;
    usdPerSec: number;
}): { month: DeploymentFile["month"]; usd: number } {
    const tailMs = (file.idleSec + SLEEP_LAG_SEC) * 1000;
    const paidUntil = file.awake ? Date.parse(file.awake.lastUse) + tailMs : 0;
    const billedFrom = Math.max(paidUntil, from.getTime());
    const usd = (Math.max(0, to.getTime() + tailMs - billedFrom) / 1000) * usdPerSec;
    return { month: { id: monthId(to), usd: monthUsd(file, to) + usd }, usd };
}

/** "Asleep. Wakes in about 65 s, about $0.19." */
export function wakeWords({ sec, usd }: { sec: number; usd: number }): string {
    return `about ${Math.round(sec)} s, about $${usd.toFixed(2)}`;
}
