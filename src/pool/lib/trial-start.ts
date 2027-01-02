import { mkdirSync } from "node:fs";
import { findUserWords } from "@genesiscz/utils/agents/orders/words";
import { resolveTranscript } from "@genesiscz/utils/ai/transcripts/resolve";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    isTrialSession,
    type PoolTrial,
    readTrials,
    type TrialWords,
    trialDir,
    trialFile,
    withPoolLock,
} from "@genesiscz/utils/pool";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";

const HOUR_MS = 3_600_000;
/** What an agent may start on words of the owner: a trial, not the pool. */
export const AGENT_LIMITS = { sessions: 2, hours: 48, wordsAgeHours: 48, quoteWords: 5 } as const;
/** A long session writes 20 MB in an hour, and the words can be older. */
const SEARCH_BYTES = 512 * 1024 * 1024;

export interface TrialWish {
    sessions: readonly string[];
    state: PoolTrial["state"];
    lastsMs: number;
    /** The owner's words and the session in which they stand; an agent needs them. */
    quote?: string;
    saidIn?: string;
}

/** Why an agent may not start this trial, before anybody looks the words up; null when it may ask. Pure. */
export function agentRefusal({ sessions, lastsMs, quote, saidIn }: TrialWish): string | null {
    const { sessions: most, hours, quoteWords } = AGENT_LIMITS;

    if (!quote || !saidIn) {
        return 'An agent needs the owner\'s own words for a trial: --quote "<their exact words>" --said-in <session>.';
    }

    if (quote.trim().split(/\s+/).length < quoteWords) {
        return `The quote has under ${quoteWords} words. Copy the whole sentence in which the owner asks for the trial.`;
    }

    if (sessions.length > most) {
        return `An agent may start a trial of ${most} sessions. The pool for all is the owner's own switch.`;
    }

    return lastsMs > hours * HOUR_MS ? `An agent may start a trial of ${hours} hours at most.` : null;
}

/** The owner's words, found in a message that they wrote in that session in the last two days. Throws when they are not there. */
async function provenWords(quote: string, saidIn: string, now: number): Promise<TrialWords> {
    const { provider, filePath, sessionId } = await resolveTranscript(saidIn);
    const after = new Date(now - AGENT_LIMITS.wordsAgeHours * HOUR_MS).toISOString();
    const found = await findUserWords({
        kind: provider,
        transcriptPath: filePath,
        quote,
        after,
        maxBytes: SEARCH_BYTES,
    });

    if (!found) {
        throw new Error(
            `These words are in no message that the user wrote in session ${sessionId} in the last ` +
                `${AGENT_LIMITS.wordsAgeHours} hours: "${quote}". Copy them exactly.`
        );
    }

    return { quote, sessionId, ...found };
}

/**
 * Starts the trial: one file for each session. The pool stays off for every other one. `prepare` runs after the wish
 * is proven and before a file is written, so a setup that fails leaves no trial behind.
 */
export async function startTrial(
    wish: TrialWish,
    by: PoolTrial["by"],
    now?: number,
    prepare: () => Promise<unknown> = async () => {}
): Promise<PoolTrial[]> {
    const refusal = by === "agent" ? agentRefusal(wish) : null;

    if (refusal) {
        throw new Error(refusal);
    }

    const words = wish.quote && wish.saidIn ? await provenWords(wish.quote, wish.saidIn, now ?? Date.now()) : undefined;
    const sessions = [
        ...new Set(await Promise.all(wish.sessions.map(async (name) => (await resolveTranscript(name)).sessionId))),
    ];
    const odd = sessions.find((session) => !isTrialSession(session));

    if (odd !== undefined) {
        throw new Error(`The session "${odd}" has a name that the shims cannot use.`);
    }

    await prepare();

    // Counted and written under one lock: two starts at the same moment see each other.
    return await withPoolLock(() => {
        // The clock of this moment: a trial can end while the words are looked up and the shims are written.
        const at = now ?? Date.now();
        const others = readTrials(at).filter(({ session }) => !sessions.includes(session));

        if (by === "agent" && others.length + sessions.length > AGENT_LIMITS.sessions) {
            const names = others.map(({ session }) => session).join(", ");
            throw new Error(
                `An agent may have ${AGENT_LIMITS.sessions} sessions on trial at once, and ${names} has one.`
            );
        }

        mkdirSync(trialDir(), { recursive: true });
        return sessions.map((session) => {
            const trial: PoolTrial = {
                v: 1,
                session,
                state: wish.state,
                until: at + wish.lastsMs,
                by,
                ...(words ? { words } : {}),
            };
            atomicWriteFileSync(trialFile(session), `${SafeJSON.stringify(trial, null, 2)}\n`);
            return trial;
        });
    });
}
