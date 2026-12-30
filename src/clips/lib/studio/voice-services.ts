import { voiceLearner, voiceLearners } from "@genesiscz/utils/ai/voices/learners";
import { LEARNED_VOICE_PROVIDERS, type LearnedVoiceProvider } from "@genesiscz/utils/ai/voices/types";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { changeJsonFile, readJsonFile } from "../json-file";
import { clipsDir } from "../paths";

/**
 * The services that learn a voice from a recording that is sent to them. Each one is off until a person turns it on, and
 * before that no question and no window offers it.
 */
const settingsSchema = z.looseObject({
    version: z.literal(1),
    services: z.record(z.string(), z.looseObject({ on: z.boolean() })).default({}),
});
const settingsPath = () => clipsDir("voice-services.json");

export const voiceServiceSchema = z.object({
    provider: z.enum(LEARNED_VOICE_PROVIDERS),
    title: z.string(),
    /** Where the recording goes. */
    site: z.string(),
    on: z.boolean(),
    /** One sentence for a person when it cannot be used now, such as an account that is missing. */
    why: z.string().nullable(),
    /** Nobody knows what he chose, because the file with it cannot be read. It counts as off. */
    unread: z.literal(true).optional(),
});
export type VoiceService = z.infer<typeof voiceServiceSchema>;

/** Null when the file cannot be read. A recording never leaves this Mac because of a broken file. */
function chosenFor(provider: LearnedVoiceProvider): { on: boolean } | null {
    try {
        return { on: readJsonFile(settingsPath(), settingsSchema)?.services[provider]?.on === true };
    } catch (error) {
        logger.warn({ error }, "[clips-voice] the choice of the voice services cannot be read");
        return null;
    }
}

export const isServiceOn = (provider: LearnedVoiceProvider): boolean => chosenFor(provider)?.on === true;

export async function voiceServices(): Promise<VoiceService[]> {
    const rows = voiceLearners().map(async (learner): Promise<VoiceService[]> => {
        const { provider, title, sendsTo: site } = learner;

        if (!site) {
            return [];
        }

        const chosen = chosenFor(provider);

        if (!chosen) {
            const why = `It is off, because the file with your choice cannot be read: ${settingsPath()}`;
            return [{ provider, title, site, on: false, why, unread: true }];
        }

        return [{ provider, title, site, on: chosen.on, why: (await learner.needs()).why }];
    });
    return (await Promise.all(rows)).flat();
}

/** Only a person turns one on. It sends nothing and costs nothing by itself. */
export function turnVoiceService(provider: LearnedVoiceProvider, on: boolean): void {
    if (!voiceLearner(provider).sendsTo) {
        throw new Error(`${voiceLearner(provider).title} learns on this Mac, so there is nothing to turn on`);
    }

    changeJsonFile(settingsPath(), settingsSchema, (now) => ({
        ...now,
        version: 1 as const,
        services: { ...now?.services, [provider]: { ...now?.services[provider], on } },
    }));
}
