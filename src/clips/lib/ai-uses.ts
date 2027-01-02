import { MODEL_ROLES } from "@genesiscz/utils/ai/catalog/roles";
import { type AiUseDeps, type AiUseSession, AiUseStopped, openAiUse } from "@genesiscz/utils/ai/consent/open";
import { readConsent, setPool, stateOf } from "@genesiscz/utils/ai/consent/store";
import type { AiUse, Sends, StartedBy } from "@genesiscz/utils/ai/consent/types";
import { Storage } from "@genesiscz/utils/storage/storage";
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
/** What a yes covers, by kind of work; each one asks for itself. */
const COVERS = {
    script: "scripts of your videos and their check",
    titles: "titles and hooks of your clips",
    read: "reading the words of your streams",
    notes: "notes on your clips",
} as const;
export type ClipsUse = keyof typeof COVERS;

const clipsUse = (use: ClipsUse, title: string): AiUse => ({
    tool: TOOL,
    toolTitle: "Clips",
    use,
    title,
    covers: COVERS[use],
    notCovered: Object.entries(COVERS).flatMap(([other, words]) => (other === use ? [] : [words])),
    offers,
});

export const CLIPS_USES = {
    script: clipsUse("script", "Write and check a script"),
    titles: clipsUse("titles", "Write titles and hooks"),
    read: clipsUse("read", "Read the words of a stream"),
    notes: clipsUse("notes", "Ask for notes on a clip"),
} as const;

/**
 * Who the question names for work that a service does for `by`: its page for a person, the agent, or the rule of the app.
 * The work of the app itself waits for nobody.
 */
export function askedBy(by: Actor, page: string): { startedBy: StartedBy; wait?: false } {
    if (by.kind === "app") {
        return { startedBy: { kind: "schedule", task: by.name ?? "clips", every: null }, wait: false };
    }

    if (by.kind === "agent") {
        const harness = by.name === "claude-code" ? "claude" : (by.name ?? "agent");
        return { startedBy: { kind: "agent", harness, session: by.session, title: null, command: "tools clips" } };
    }

    return { startedBy: { kind: "page", page } };
}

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
    purpose: string;
    /** What is sent to the model. */
    sends: Sends;
    /** Tokens that the work is counted to take; null when nobody knows. */
    counted: number | null;
    startedBy: StartedBy;
    /** Nobody waits for an answer: the question is shown and the run stops. */
    wait?: false;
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
        {
            use,
            purpose: ask.purpose,
            sends: ask.sends,
            counted: ask.counted,
            startedBy: ask.startedBy,
            wait: ask.wait,
            prefer,
        },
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
