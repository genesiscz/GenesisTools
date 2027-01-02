import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { z } from "zod";
import { aiDataDir } from "../config/paths";
import { GPU_MODEL_IDS, type GpuModelId } from "./models";

/** How long before the company would stop it a GPU already counts as asleep, so the answer is never too hopeful. */
export const AWAKE_MARGIN_SEC = 15;

const deploymentSchema = z.object({
    version: z.literal(1),
    model: z.enum(GPU_MODEL_IDS),
    accountId: z.string().min(1),
    url: z.string().url(),
    /** `GpuCompany.place()` at set-up. Absent in a file of an earlier set-up, which is then not compared. */
    place: z.string().min(1).optional(),
    /** `GpuCompany.program()` at set-up. Absent in a file of an earlier set-up, which counts as another program. */
    program: z.string().min(1).optional(),
    idleSec: z.number().int().positive(),
    /** Set by the person at set-up. There is no default. */
    monthLimitUsd: z.number().positive(),
    /** The last five measured starts. */
    startsSec: z.array(z.number()),
    awake: z.object({ since: z.string(), lastUse: z.string() }).nullable(),
    /** The own count of this Mac. The bill of the company is the truth. */
    month: z.object({ id: z.string(), usd: z.number() }),
});
export type DeploymentFile = z.infer<typeof deploymentSchema>;

const pathOf = (model: GpuModelId): string => aiDataDir("gpu", `${model}.json`);

/** Modal bills by the month in UTC. */
export const monthId = (now: Date): string => now.toISOString().slice(0, 7);

export function monthUsd(file: DeploymentFile, now: Date): number {
    return file.month.id === monthId(now) ? file.month.usd : 0;
}

/** Whether a request now surely reaches a running GPU. Pure: nothing is asked. */
export function isAwake(file: DeploymentFile, now: Date): boolean {
    if (!file.awake) {
        return false;
    }

    const until = Date.parse(file.awake.lastUse) + (file.idleSec - AWAKE_MARGIN_SEC) * 1000;
    return now.getTime() < until;
}

export function readDeployment(model: GpuModelId): DeploymentFile | null {
    const path = pathOf(model);

    if (!existsSync(path)) {
        return null;
    }

    return deploymentSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
}

export function saveDeployment(file: DeploymentFile): void {
    const path = pathOf(file.model);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(path, SafeJSON.stringify(deploymentSchema.parse(file), null, 2), { mode: 0o600 });
}

/** Two messages at once never lose each other's count. */
export async function updateDeployment(
    model: GpuModelId,
    change: (file: DeploymentFile) => DeploymentFile
): Promise<DeploymentFile | null> {
    const path = pathOf(model);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

    return withFileLock(`${path}.lock`, async () => {
        const file = readDeployment(model);

        if (!file) {
            return null;
        }

        const next = change(file);
        saveDeployment(next);
        return next;
    });
}

export function forgetDeployment(model: GpuModelId): void {
    const path = pathOf(model);

    if (existsSync(path)) {
        unlinkSync(path);
    }
}
