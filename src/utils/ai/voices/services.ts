import { logger } from "@genesiscz/utils/logger";
import { voiceLearner, voiceLearners } from "./learners";
import type { VoiceService } from "./schemas";
import { changeVoiceSettings, readVoiceSettings, voiceSettingsPath } from "./settings";
import type { LearnedVoiceProvider } from "./types";

/**
 * The services that learn a voice from a recording that is sent to them. Each one is off until a person turns it on, and
 * before that no question and no window offers it.
 */

/** Null when the file cannot be read. A recording never leaves this Mac because of a broken file. */
function chosenFor(provider: LearnedVoiceProvider): { on: boolean } | null {
    try {
        return { on: readVoiceSettings().services[provider]?.on === true };
    } catch (error) {
        logger.warn({ error }, "[voices] the choice of the voice services cannot be read");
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
            const why = `It is off, because the file with your choice cannot be read: ${voiceSettingsPath()}`;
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

    changeVoiceSettings((now) => ({
        ...now,
        services: { ...now.services, [provider]: { ...now.services[provider], on } },
    }));
}
