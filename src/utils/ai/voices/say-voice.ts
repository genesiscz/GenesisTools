import { logger } from "@genesiscz/utils/logger";
import {
    DEFAULT_APP_NAME,
    resolveOver,
    type SayAppConfig,
    SayConfigManager,
    type SayProvider,
    type SettableField,
    stripUndefined,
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
 * wins over the provider of a profile. A saved voice of another provider or account keeps it, so a learned voice with the
 * name of a system voice takes nothing over.
 */
export function learnedFor(speaks: Speaks, typed: { voice: boolean; provider: boolean }): SayVoice | null {
    const learned = speaks.voice ? sayVoiceOf(speaks.voice) : null;

    if (!learned || (typed.voice && !typed.provider)) {
        return learned;
    }

    const { provider, account } = speaks;
    const fits = provider ? provider === learned.provider : !account || account === learned.account;
    return fits ? learned : null;
}

const SAVED = { voice: false, provider: false } as const;

/** The fields of a profile that say who speaks. The others (volume, mute) stay as they are. */
const SPEAKS = ["voice", "provider", "account", "model", "language"] as const satisfies readonly (keyof SayAppConfig)[];

const NOBODY = Object.fromEntries(SPEAKS.map((field) => [field, null]));

/** One of these in a profile, or typed for one message, means somebody else than the learned voice that is there. */
const NAMES_A_SPEAKER = ["voice", "provider", "account"] as const satisfies readonly (keyof SayAppConfig)[];

/**
 * Whether somebody gave the profile a learned voice, which always writes the provider too. ZONOS3 speaks only with learned
 * voices, so a profile that names it had one, also when the voice is gone by now.
 */
const isLearnedSpeaker = (profile: SayAppConfig): boolean =>
    profile.provider === "zonos3" ||
    profile.provider === "gpu" ||
    (Boolean(profile.provider) && learnedFor(profile, SAVED) !== null);

/** The profile as it was before it got a learned voice, whose provider and account fit no other voice. */
function withoutLearned(profile: SayAppConfig): SayAppConfig {
    if (!isLearnedSpeaker(profile)) {
        return profile;
    }

    let before: Record<string, unknown> = {};

    try {
        before = readVoiceSettings().sayBefore[profile.name] ?? {};
    } catch (error) {
        logger.warn({ error, profile: profile.name }, "[voices] what this profile spoke with before cannot be read");
    }

    return Object.assign({ ...profile }, NOBODY, before);
}

/** What somebody typed for one message. */
export interface TypedSpeaker {
    voice?: string;
    provider?: SayProvider;
    account?: { id: string; name: string; provider: SayProvider };
    /** The profile loses its own voice with this call. */
    dropsVoice?: boolean;
}

/**
 * The learned voice when it fits what was typed beside it. Another provider means somebody else. Another account of the same
 * provider is refused, because it is never replaced by the one that holds the voice.
 */
function fitting(learned: SayVoice | null, { provider, account }: TypedSpeaker): SayVoice | null {
    if (!learned || (provider ?? account?.provider ?? learned.provider) !== learned.provider) {
        return null;
    }

    if (account && account.id !== learned.account) {
        throw new Error(`the account ${account.name} does not hold the voice ${learned.name}, another account does`);
    }

    return learned;
}

function typedVoice({ voice, ...beside }: TypedSpeaker): SayVoice | null {
    const provider = beside.provider ?? beside.account?.provider;
    return voice
        ? fitting(learnedFor({ voice, provider }, { voice: true, provider: Boolean(provider) }), beside)
        : null;
}

/**
 * Who speaks for a profile: the one answer for `tools say`, for the callers of `speakWithProfile` and for the Voices window.
 * With `learned` that voice speaks, with the provider, model and account that it brings. Without it the profile does, and
 * nothing in there comes from a learned voice.
 */
export async function saySpeaker({
    app = DEFAULT_APP_NAME,
    typed = {},
    manager = new SayConfigManager(),
}: {
    app?: string;
    typed?: TypedSpeaker;
    manager?: SayConfigManager;
} = {}): Promise<{ profile: SayAppConfig; learned: SayVoice | null }> {
    const base = await manager.getDefaultApp();
    const own = app === DEFAULT_APP_NAME ? undefined : await manager.getApp(app);
    const over = (top: SayAppConfig, under: SayAppConfig) => ({
        ...(own ? resolveOver(top, under) : under),
        name: app,
    });
    const isNamed = NAMES_A_SPEAKER.some((field) => own?.[field] != null);
    const saved = over(own ?? base, isNamed ? withoutLearned(base) : base);
    const { voice, provider, account, dropsVoice } = typed;
    const learned = voice ? typedVoice(typed) : dropsVoice ? null : fitting(learnedFor(saved, SAVED), typed);
    const isOther = Boolean(voice || provider || account || dropsVoice);
    return { profile: !learned && isOther ? over(withoutLearned(own ?? base), withoutLearned(base)) : saved, learned };
}

const PROVIDER_NAMES: Readonly<Record<SayProvider, string>> = {
    macos: "macOS",
    xai: "xAI",
    openai: "OpenAI",
    elevenlabs: "ElevenLabs",
    zyphra: "ZONOS3-Small",
    zonos3: "a voice that is not on this Mac any more",
    gpu: "a copy that is not on this Mac any more",
};

function wordsOf({ voice, provider }: Speaks): string {
    const where = PROVIDER_NAMES[provider ?? "macos"];
    return provider === "zonos3" || provider === "gpu" ? where : voice ? `${voice}, ${where}` : `the voice of ${where}`;
}

export async function sayProfiles(manager = new SayConfigManager()): Promise<SayProfile[]> {
    const rows = (await manager.listApps()).map(async ({ name }): Promise<SayProfile> => {
        const { profile, learned } = await saySpeaker({ app: name, manager });
        const own = await manager.getApp(name);
        const asDefault = name !== DEFAULT_APP_NAME && !own?.voice && !own?.provider;
        return { app: name, speaksWith: learned?.name ?? wordsOf(profile), voiceId: learned?.id ?? null, asDefault };
    });
    return Promise.all(rows);
}

/**
 * Ends a learned voice. Each profile that spoke with it speaks with what it had before, so no message of a tool falls
 * silent. A voice that could not be ended at its service keeps its profiles, and one whose profiles could not go back stays.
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
    const spoken: SayAppConfig[] = [];

    for (const profile of await manager.listApps()) {
        if (profile.voice && (await saySpeaker({ app: profile.name, manager })).learned?.id === id) {
            spoken.push({ ...profile });
        }
    }

    const { sayBefore } = readVoiceSettings();

    try {
        for (const { name } of spoken) {
            await speakForSay({ app: name, id: null, manager });
        }

        await forgetVoice(id, learner);
    } catch (error) {
        try {
            for (const { name, ...profile } of spoken) {
                await manager.patchApp(name, profile);
            }

            changeVoiceSettings((settings) => ({ ...settings, sayBefore }));
        } catch (undo) {
            logger.error({ error: undo, voice: id }, "[voices] the voice stays, but not every profile has it back");
        }

        throw error;
    }
}

/** Gives a profile a learned voice, or with null what it spoke with before that. `patch` and `unset` go into the same write. */
export async function speakForSay({
    app,
    id,
    patch = {},
    unset,
    manager = new SayConfigManager(),
}: {
    app: string;
    id: string | null;
    patch?: Partial<Omit<SayAppConfig, "name">>;
    unset?: readonly SettableField[];
    manager?: SayConfigManager;
}): Promise<void> {
    const now = await manager.getApp(app);

    if (id === null) {
        const before = readVoiceSettings().sayBefore[app];
        const nothing = Object.fromEntries(SPEAKS.map((field) => [field, null]));
        await manager.patchApp(app, { ...nothing, ...before, ...stripUndefined(patch) }, unset);
        changeVoiceSettings(({ sayBefore: { [app]: _done, ...sayBefore }, ...rest }) => ({ ...rest, sayBefore }));
        return;
    }

    const { voice, provider, account } = asSayVoice(getLearnedVoice(id));

    const has = now?.voice ? (await saySpeaker({ app, manager })).learned : null;

    // From one learned voice to another, what was there before both of them stays the way back.
    if (!has) {
        const before = Object.fromEntries(SPEAKS.map((field) => [field, now?.[field] ?? null]));
        changeVoiceSettings((settings) => ({ ...settings, sayBefore: { ...settings.sayBefore, [app]: before } }));
    }

    const speaker = { voice, provider, account, model: null, language: null };
    await manager.patchApp(app, { ...speaker, ...stripUndefined(patch) }, unset);
}

/**
 * Saves a change that somebody typed for a profile. The name of a learned voice brings its provider and its account along.
 * Another voice than the learned one of the profile starts from what was there before that one, and the provider or the
 * account that it already has changes nothing. `account` is the one that `patch` names, looked up.
 */
export async function changeSayProfile({
    app,
    patch,
    account,
    unset = [],
    manager = new SayConfigManager(),
}: {
    app: string;
    patch: Partial<Omit<SayAppConfig, "name">>;
    account?: TypedSpeaker["account"];
    unset?: readonly SettableField[];
    manager?: SayConfigManager;
}): Promise<void> {
    const { voice, provider, account: _account, model, ...rest } = patch;
    const learned = typedVoice({ voice: voice ?? undefined, provider: provider ?? undefined, account });
    const now = await manager.getApp(app);

    if (learned) {
        await speakForSay({ app, id: learned.id, patch: rest, unset, manager });
    } else if (now && isLearnedSpeaker(now) && NAMES_A_SPEAKER.some((name) => patch[name] || unset.includes(name))) {
        const own = learnedFor(now, SAVED);
        const isSameAccount = !patch.account || (account !== undefined && account.id === own?.account);
        const stays = own && !voice && (!provider || provider === own.provider) && isSameAccount;

        if (stays && !NAMES_A_SPEAKER.some((name) => unset.includes(name))) {
            await manager.patchApp(app, model === undefined ? rest : { ...rest, model }, unset);
        } else {
            await speakForSay({ app, id: null, patch, unset, manager });
        }
    } else {
        await manager.patchApp(app, patch, unset);
    }
}
