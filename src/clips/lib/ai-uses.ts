import { MODEL_ROLES } from "@genesiscz/utils/ai/catalog/roles";
import { type AiUseDeps, type AiUseSession, AiUseStopped, openAiUse } from "@genesiscz/utils/ai/consent/open";
import { readConsent, setPool, stateOf } from "@genesiscz/utils/ai/consent/store";
import type { AiUse, Asker } from "@genesiscz/utils/ai/consent/types";
import { Storage } from "@genesiscz/utils/storage/storage";
import { actorHere } from "./clip-decision";
import type { Actor } from "./decision";
import { HeldError } from "./service/job-runners";

/**
 * The four kinds of work for which clips uses an AI account of the person. A yes holds for one kind, and only a Claude
 * subscription is offered, with Claude Sonnet at low effort (the owner's decision).
 */
const TOOL = "clips";
const offers: AiUse["offers"] = [
    {
        provider: "anthropic-sub",
        model: MODEL_ROLES.anthropic.clipTitles,
        modelTitle: "Claude Sonnet 5.6, low effort",
    },
];
const clipsUse = (use: string, title: string): AiUse => ({ tool: TOOL, toolTitle: "Clips", use, title, offers });

export const CLIPS_USES = {
    script: clipsUse("script", "Write and check a script"),
    titles: clipsUse("titles", "Write titles and hooks"),
    read: clipsUse("read", "Read the words of a stream"),
    notes: clipsUse("notes", "Ask for notes on a clip"),
} as const;
export type ClipsUse = keyof typeof CLIPS_USES;

/** The app works by itself in the background; a person and an agent are what they are. */
export const askerOf = (by: Actor): Asker => (by.kind === "app" ? "background" : by.kind);
export const askerHere = (): Asker => askerOf(actorHere());

const storage = new Storage(TOOL);

/** The account that was chosen before the dialog came. It is read while the pool is empty and is never deleted. */
export async function savedTitleAccount(): Promise<string | null> {
    const pooled = readConsent().tools[TOOL]?.pool[0];
    return pooled ?? (await storage.getConfigValue<string>("titlesAccount")) ?? null;
}

/** The account in "Who does what" and `--save-account`: the turn of clips is this one account. */
export async function saveClipsAccount(accountId: string): Promise<void> {
    await setPool(TOOL, [accountId], CLIPS_USES.titles);
}

/** Where a test puts an invented dialog, account and model. */
export interface ClipsUseDeps {
    deps?: Partial<AiUseDeps>;
}

export interface ClipsAsk extends ClipsUseDeps {
    use: ClipsUse;
    /** One plain sentence about this piece of work, for the dialog. */
    about: string;
    /** Tokens that the work is counted to take; null when nobody knows. */
    counted: number | null;
    asker: Asker;
    /** An account that the series or a flag names: it is ticked first. */
    account?: string | null;
    signal?: AbortSignal;
    onWait?: (say: string) => void;
    /** The `fetch` of the session, so a call reaches only the hosts it allows. */
    fetch?: typeof fetch;
}

/** Asks for the account when nobody said yes yet. It throws `AiUseStopped`, and nothing is bound before the yes. */
export async function openClipsUse(ask: ClipsAsk): Promise<AiUseSession> {
    const use = CLIPS_USES[ask.use];
    const prefer = ask.account ? [ask.account] : [];
    const file = readConsent();
    const old = file.tools[TOOL]?.pool.length ? null : await storage.getConfigValue<string>("titlesAccount");

    // Only for the first question: a yes for another account must not be asked for again and again.
    if (old && !prefer.length && stateOf(file, TOOL, ask.use, new Date()).kind !== "yes") {
        prefer.push(old);
    }

    return openAiUse(
        { use, about: ask.about, counted: ask.counted, asker: ask.asker, prefer },
        { signal: ask.signal, onWait: ask.onWait, fetch: ask.fetch, deps: ask.deps }
    );
}

/** In a job of the app a limit with a known end is a wait, so the work goes on by itself. Else the error as it was. */
export function heldForLimit(error: unknown, by: Actor): unknown {
    const stop = stopOfAccount(error);
    return by.kind === "app" && stop?.code === "limit" && stop.until ? new HeldError(stop.message, stop.until) : error;
}

/** The stop of the account use somewhere in an error and its causes. */
export function stopOfAccount(error: unknown): AiUseStopped | null {
    for (let at = error; at instanceof Error; at = at.cause) {
        if (at instanceof AiUseStopped) {
            return at;
        }
    }

    return null;
}
