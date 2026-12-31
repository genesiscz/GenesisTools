import type { SayProvider } from "@genesiscz/utils/macos/SayConfigManager";
import type { SayAccount } from "./credential";

interface SpeakerSettings {
    voice?: string | null;
    provider?: SayProvider | null;
    model?: string | null;
    account?: string | null;
}

/** What stands in the command itself. Everything else comes from the profile. */
export type TypedSpeaker = Partial<Record<"app" | "account" | "provider" | "model" | "voice", string | true>>;

/** The same options again, so that a printed command speaks with the same voice. */
export function typedOptions(typed: TypedSpeaker): string[] {
    const { app, account, provider, model, voice } = typed;
    return Object.entries({ app, account, provider, model, voice }).flatMap(([name, value]) =>
        typeof value === "string" ? [`--${name}`, value] : []
    );
}

/**
 * Who speaks in the end. The account decides the provider, and then the voice and the model of the profile belong to the
 * old one (a macOS voice sent to xAI), so they go unless they were typed. No key is read here.
 */
export async function accountSpeaker<Settings extends SpeakerSettings>({
    settings,
    asked,
    unfit,
    typed,
    find,
}: {
    settings: Settings;
    /** The account that was typed, when it was found already. */
    asked: SayAccount | null;
    /** Why the typed account cannot speak. */
    unfit: string | null;
    typed: TypedSpeaker;
    find: (selector: string) => Promise<SayAccount | Error>;
}): Promise<{ settings: Settings; provider: SayProvider; account: SayAccount | null; error: string | null }> {
    const provider = settings.provider ?? "macos";
    const found = unfit ? new Error(unfit) : (asked ?? (settings.account ? await find(settings.account) : null));

    if (!found || found instanceof Error) {
        return { settings, provider, account: null, error: found?.message ?? null };
    }

    if (typed.provider && typed.provider !== found.provider) {
        const error = `--provider ${typed.provider} does not match account ${found.entry.name} (${found.provider})`;
        return { settings, provider, account: null, error };
    }

    const isOther = found.provider !== provider;
    return {
        settings: {
            ...settings,
            voice: isOther && !typed.voice ? null : settings.voice,
            model: isOther && !typed.model ? null : settings.model,
        },
        provider: found.provider,
        account: found,
        error: null,
    };
}
