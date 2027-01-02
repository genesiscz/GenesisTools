import { readSessionBackward } from "@genesiscz/utils/agent-sessions/session-backward";
import { ownPromptText, withoutDelegationLabel } from "@genesiscz/utils/ai/transcripts/prompt-parts";

const flat = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Finds words of the user in their own messages of a session, newest first: the proof that an order, or a yes to one,
 * is theirs. A tool result, a peer's message or a compaction summary that holds the same words does not count, and neither
 * does a message that an agent sent through the tools of T3 Code: its label says that the user did not type it.
 */
export async function findUserWords(options: {
    /** The harness of the session. */
    kind: string;
    transcriptPath: string;
    quote: string;
    /** Only messages written after this time. */
    after?: string;
}): Promise<{ at?: string } | null> {
    const wanted = flat(options.quote);

    if (!wanted) {
        return null;
    }

    const after = options.after ? Date.parse(options.after) : Number.NEGATIVE_INFINITY;
    let found: { at?: string } | null = null;

    await readSessionBackward({
        kind: options.kind,
        transcriptPath: options.transcriptPath,
        until: (entry) => {
            if (entry.timestamp && Date.parse(entry.timestamp) < after) {
                return true;
            }

            const isSent = withoutDelegationLabel(entry.text) !== entry.text;

            if (entry.role !== "user" || isSent || !flat(ownPromptText(entry.text) ?? "").includes(wanted)) {
                return false;
            }

            found = entry.timestamp ? { at: entry.timestamp } : {};
            return true;
        },
    });

    return found;
}
