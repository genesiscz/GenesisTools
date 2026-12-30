import {
    DEFAULT_APP_NAME,
    type SayAppConfig,
    SayConfigManager,
    type SayProvider,
} from "@genesiscz/utils/macos/SayConfigManager";
import { forgetVoice } from "./learn";
import type { SayProfile } from "./schemas";
import { changeVoiceSettings, readVoiceSettings } from "./settings";
import { getLearnedVoice, listLearnedVoices, spokenName } from "./store";
import type { LearnedVoice, VoiceLearner } from "./types";

/** `tools say` speaks with a learned voice: by its name for one message, or for each message of a profile. */

export interface SayVoice {
    id: string;
    name: string;
    provider: SayProvider;
    /** What the engine of that provider calls it. */
    voice: string;
    model: string;
    /** The account that holds it at a service. */
    account: string | null;
}

const asSayVoice = (voice: LearnedVoice): SayVoice => ({
    id: voice.id,
    name: voice.name,
    provider: voice.provider,
    voice: spokenName(voice),
    model: voice.model,
    account: voice.held?.accountId ?? null,
});

/** The learned voice with this id or this name, or null. Of two with one name it is the newer one. */
export function sayVoiceOf(wanted: string): SayVoice | null {
    const voices = listLearnedVoices();
    const name = wanted.trim().toLowerCase();
    const found =
        voices.find((voice) => voice.id === wanted || spokenName(voice) === wanted) ??
        voices.findLast((voice) => voice.name.toLowerCase() === name);
    return found ? asSayVoice(found) : null;
}

type Speaks = Pick<SayAppConfig, "voice" | "provider" | "account" | "model" | "language">;

/**
 * What a message is spoken with when its voice is a learned one, else null. The name of a learned voice that somebody types
 * wins over the provider of a profile. A saved voice of another provider keeps its provider, so a learned voice with the
 * name of a system voice takes nothing over.
 */
export function learnedFor({ voice, provider }: Speaks, typed: { voice: boolean; provider: boolean }): SayVoice | null {
    const learned = voice ? sayVoiceOf(voice) : null;
    const isFree = !provider || (typed.voice && !typed.provider);
    return learned && (isFree || provider === learned.provider) ? learned : null;
}

const SAVED = { voice: false, provider: false } as const;

/** The fields of a profile that say who speaks. The others (volume, mute) stay as they are. */
const SPEAKS = ["voice", "provider", "account", "model", "language"] as const satisfies readonly (keyof SayAppConfig)[];

const PROVIDER_NAMES: Readonly<Record<SayProvider, string>> = {
    macos: "macOS",
    xai: "xAI",
    openai: "OpenAI",
    elevenlabs: "ElevenLabs",
    zonos3: "a voice that is not on this Mac any more",
};

function wordsOf({ voice, provider }: Speaks): string {
    const where = PROVIDER_NAMES[provider ?? "macos"];
    return provider === "zonos3" ? where : voice ? `${voice}, ${where}` : `the voice of ${where}`;
}

export async function sayProfiles(manager = new SayConfigManager()): Promise<SayProfile[]> {
    const rows = (await manager.listApps()).map(async ({ name }): Promise<SayProfile> => {
        const speaks = await manager.resolveApp(name);
        const learned = learnedFor(speaks, SAVED);
        const own = await manager.getApp(name);
        const asDefault = name !== DEFAULT_APP_NAME && !own?.voice && !own?.provider;
        return { app: name, speaksWith: learned?.name ?? wordsOf(speaks), voiceId: learned?.id ?? null, asDefault };
    });
    return Promise.all(rows);
}

/**
 * Ends a learned voice. Each profile that spoke with it speaks with what it had before, so no message of a tool falls
 * silent. A voice that could not be ended at its service keeps its profiles.
 */
export async function endVoice({
    id,
    learner,
    manager = new SayConfigManager(),
}: {
    id: string;
    learner?: VoiceLearner;
    manager?: SayConfigManager;
}): Promise<void> {
    const spoken = (await manager.listApps())
        .filter((app) => learnedFor(app, SAVED)?.id === id)
        .map(({ name }) => name);
    await forgetVoice(id, learner);

    for (const app of spoken) {
        await speakForSay({ app, id: null, manager });
    }
}

/** Gives a profile a learned voice, or with null what it spoke with before that. */
export async function speakForSay({
    app,
    id,
    manager = new SayConfigManager(),
}: {
    app: string;
    id: string | null;
    manager?: SayConfigManager;
}): Promise<void> {
    const now = await manager.getApp(app);
    const own = now ? learnedFor(now, SAVED) : null;

    if (id === null) {
        const before = readVoiceSettings().sayBefore[app];
        await manager.unsetAppFields(app, SPEAKS);
        await manager.patchApp(app, before ?? {});
        changeVoiceSettings(({ sayBefore: { [app]: _done, ...sayBefore }, ...rest }) => ({ ...rest, sayBefore }));
        return;
    }

    const { voice, provider, account } = asSayVoice(getLearnedVoice(id));

    // From one learned voice to another, what was there before both of them stays the way back.
    if (!own) {
        const before = Object.fromEntries(SPEAKS.map((field) => [field, now?.[field] ?? null]));
        changeVoiceSettings((settings) => ({ ...settings, sayBefore: { ...settings.sayBefore, [app]: before } }));
    }

    await manager.patchApp(app, { voice, provider, account, model: null, language: null });
}
