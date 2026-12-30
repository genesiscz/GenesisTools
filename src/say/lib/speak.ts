import { ai } from "@genesiscz/utils/ai/tasks/facade";
import { type SayVoice, saySpeaker } from "@genesiscz/utils/ai/voices/say-voice";
import { logger } from "@genesiscz/utils/logger";
import { SayConfigManager } from "@genesiscz/utils/macos/SayConfigManager";
import { normalizeVolume } from "@genesiscz/utils/macos/tts";
import { checkSayAccountCredential, findSayAccount, recordSayAccountUsage } from "./credential";

export interface SpeakWithProfileOptions {
    text: string;
    app?: string;
    wait?: boolean;
}

type How = Pick<NonNullable<Parameters<typeof ai.speak>[1]>, "app" | "rate" | "volume" | "wait">;

/** With the key of the account that holds the voice, which pays for the message, or with no account for a voice of this Mac. */
async function speakLearned(text: string, learned: SayVoice, how: How, onAudio: () => void): Promise<void> {
    const account = learned.account ? await findSayAccount(learned.account) : null;
    const credential = account ? await checkSayAccountCredential({ account, fallback: false }) : null;

    if (credential && credential.kind !== "ok") {
        throw new Error(credential.reason);
    }

    let isPaid = false;

    try {
        await ai.speak(text, {
            ...how,
            provider: learned.provider,
            voice: learned.voice,
            model: learned.model,
            language: "auto",
            apiKey: credential?.apiKey,
            onAudio: () => {
                isPaid = account !== null;
                onAudio();
            },
        });
    } finally {
        if (account && isPaid) {
            await recordSayAccountUsage({ account, model: learned.model, characters: text.length }).catch((error) =>
                logger.warn({ error }, "[say] could not record the account's usage; speech goes on")
            );
        }
    }
}

/**
 * Resolve the per-app `say` profile (mute, voice, rate, volume), then speak with its learned voice, or via the
 * macOS TTS provider. Used by callers that want the same profile-aware behaviour as
 * the `tools say` CLI without re-implementing config resolution.
 *
 * Mute precedence:
 *   - global.mute → silence
 *   - apps[<app>|default].mute === true → silence
 */
export async function speakWithProfile(options: SpeakWithProfileOptions): Promise<void> {
    const { text, app, wait } = options;
    const mgr = new SayConfigManager();

    if (await mgr.isMuted(app)) {
        process.stderr.write("[say] muted\n");
        return;
    }

    const { profile, learned } = await saySpeaker({ app, manager: mgr });
    const volume = profile.volume != null ? normalizeVolume(profile.volume) : undefined;
    const how: How = { app: "say", rate: profile.rate ?? undefined, volume, wait };

    if (learned) {
        let isHeard = false;

        try {
            return await speakLearned(text, learned, how, () => {
                isHeard = true;
            });
        } catch (error) {
            // Its beginning was heard, and nobody wants to hear that twice.
            if (isHeard) {
                throw error;
            }

            // As in `tools say`: the message is heard anyway, with the voice of this Mac.
            logger.warn({ error, app, provider: learned.provider }, "[say] the learned voice did not speak");
            process.stderr.write(`[say] ${learned.name} did not speak, falling back to macos\n`);
        }
    }

    // `provider` stays "local", NOT "macos": it is a KIND, meaning "the first
    // available local speaker", and naming macos outright would silently stop
    // honouring anything else that registers as one. `app: "say"` is what lets
    // `defaults.app.say.tts` override that without this file knowing about it.
    await ai.speak(text, {
        ...how,
        provider: "local",
        voice: learned ? undefined : (profile.voice ?? undefined),
    });
}
