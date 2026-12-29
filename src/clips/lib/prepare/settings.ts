import { Storage } from "@genesiscz/utils/storage/storage";
import { z } from "zod";

const storage = new Storage("clips");

const loadSchema = z.object({
    /** Percent of the time that a scan or a transcription works; it rests for the other part. */
    maxLoad: z.number().min(5).max(100).default(80),
    threads: z.number().int().min(1).max(64).default(4),
});
/** How hard `prepare` may work this Mac. */
export type LoadSettings = z.infer<typeof loadSchema>;

export async function loadSettings(): Promise<LoadSettings> {
    return loadSchema.parse((await storage.getConfigValue<unknown>("load")) ?? {});
}

export async function saveLoadSettings(change: Partial<LoadSettings>): Promise<LoadSettings> {
    let next = loadSchema.parse({});
    // Read and written under one lock, so that two changes at once keep each other's keys.
    await storage.atomicConfigUpdate<{ load?: unknown }>((config) => {
        next = loadSchema.parse({ ...loadSchema.parse(config.load ?? {}), ...change });
        config.load = next;
    });
    return next;
}
