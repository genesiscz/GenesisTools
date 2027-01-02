import { ai } from "@genesiscz/utils/ai/tasks/facade";
import { bookSpeech } from "@genesiscz/utils/ai/tasks/speech-booking";
import { speakRented } from "@genesiscz/utils/ai/voices/rented";
import { type SayVoice, saySpeaker } from "@genesiscz/utils/ai/voices/say-voice";
import { playBuffer } from "@genesiscz/utils/audio/playback";
import { logger } from "@genesiscz/utils/logger";
import { SayConfigManager } from "@genesiscz/utils/macos/SayConfigManager";
import { normalizeVolume } from "@genesiscz/utils/macos/tts";
import { checkSayAccountCredential, findSayAccount } from "./credential";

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

    const booking = bookSpeech({ app: "say", provider: learned.provider, accountId: account?.entry.id, text });

    try {
        await ai.speak(text, {
            ...how,
            provider: learned.provider,
            voice: learned.voice,
            model: learned.model,
            language: "auto",
            apiKey: credential?.apiKey,
            onAudio,
            onRequest: booking.onRequest,
        });
    } finally {
        await booking.done();
    }
}

/** False when the voice made no sound, so the message still needs a speaker. */
async function triedLearned(text: string, learned: SayVoice, how: How, app: string | undefined): Promise<boolean> {
    let isHeard = false;

    try {
        await speakLearned(text, learned, how, () => {
            isHeard = true;
        });
        return true;
    } catch (error) {
        // Its beginning was heard, and nobody wants to hear that twice.
        if (isHeard) {
            throw error;
        }

        // As in `tools say`: the message is heard anyway, with the voice of this Mac.
        logger.warn({ error, app, provider: learned.provider }, "[say] the learned voice did not speak");
        process.stderr.write(`[say] ${learned.name} did not speak, falling back to macos\n`);
        return false;
    }
}

/** A copy on a rented GPU never wakes it here: asleep, the voice of this Mac that it came from speaks. */
async function speakCopy(text: string, copy: SayVoice, how: How, app: string | undefined): Promise<void> {
    const rented = await speakRented({ voice: copy, text, wake: false, mayStandIn: true, app: how.app });

    if (rented.kind === "spoken") {
        await playBuffer(rented.audio, rented.contentType, { volume: how.volume, wait: how.wait });
        return;
    }

    process.stderr.write(`${rented.line}\n`);
    const standIn = rented.kind === "stand-in" ? rented.standIn : null;

    if (standIn && (await triedLearned(text, standIn, how, app))) {
        return;
    }

    await ai.speak(text, { ...how, provider: "local" });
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

    if (learned?.provider === "gpu") {
        return speakCopy(text, learned, how, app);
    }

    if (learned && (await triedLearned(text, learned, how, app))) {
        return;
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
