import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { underLock } from "@genesiscz/utils/storage/under-lock";
import { z } from "zod";
import { voicesDir } from "./store";

/** What a person chose about the learned voices. A field of a newer version stays when this one writes. */
const settingsSchema = z.looseObject({
    version: z.literal(1),
    /** The services that get a recording. One that is not here is off. */
    services: z.record(z.string(), z.looseObject({ on: z.boolean() })).default({}),
    /** By model and part: the parts that a person speaks with. One that is not here is off. */
    models: z
        .record(
            z.string(),
            z.looseObject({ parts: z.record(z.string(), z.looseObject({ on: z.boolean() })).default({}) })
        )
        .default({}),
    /** What each profile of `tools say` spoke with before it got a learned voice, so it can go back to it. */
    sayBefore: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
});
export type VoiceSettings = z.infer<typeof settingsSchema>;

export const voiceSettingsPath = (): string => join(voicesDir(), "settings.json");

/** A file that cannot be read throws, so that nobody takes it for "nothing was chosen". */
export function readVoiceSettings(): VoiceSettings {
    const path = voiceSettingsPath();
    return settingsSchema.parse(
        existsSync(path) ? SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }) : { version: 1 }
    );
}

export function changeVoiceSettings(change: (now: VoiceSettings) => VoiceSettings): void {
    const path = voiceSettingsPath();
    underLock(path, () => {
        const next = settingsSchema.parse(change(readVoiceSettings()));
        atomicWriteFileSync(path, `${SafeJSON.stringify(next, null, 2)}\n`);
    });
}

/** Whether a person chose to speak with this part. A file that cannot be read chooses nothing, and the voice still speaks. */
export function usesPart(model: string, part: string): boolean {
    try {
        return readVoiceSettings().models[model]?.parts[part]?.on === true;
    } catch (error) {
        logger.warn({ error, model, part }, "[voices] the choice of the parts cannot be read");
        return false;
    }
}

export function choosePart({ model, part, on }: { model: string; part: string; on: boolean }): void {
    changeVoiceSettings((now) => {
        const known = now.models[model];
        const parts = { ...known?.parts, [part]: { ...known?.parts[part], on } };
        return { ...now, models: { ...now.models, [model]: { ...known, parts } } };
    });
}
