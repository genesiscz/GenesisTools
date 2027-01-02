import { whoIsCallingHere } from "@genesiscz/utils/agent/caller-identity";
import { createNativeHistoryAdapter } from "@genesiscz/utils/agent-sessions";
import { SEARCH_PROVIDERS } from "@genesiscz/utils/agent-sessions/search";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatCount } from "@genesiscz/utils/format";
import { heldTerms, termsPattern } from "@genesiscz/utils/text/question-terms";
import type { BrainSource } from "../types";

const SESSIONS_EACH = 300;
/** Above what the index keeps of one session (HISTORY_METADATA_LIMITS), so a match is never cut off. */
const ALL_WORDS = 64_000;

export const sessionsSource: BrainSource = {
    label: "Agent sessions",
    reads: "what you asked Claude, Codex and Grok (the start of each session, about 5,000 characters), not what they answered",
    models: true,
    days: 180,
    // A session that was continued in another one holds the same words again.
    repeats: true,
    async find({ terms, since, until, signal }) {
        const own = whoIsCallingHere().sessionId;
        const pages = await Promise.all(
            SEARCH_PROVIDERS.map((kind) =>
                createNativeHistoryAdapter({ kind }).search({
                    query: termsPattern(terms),
                    regex: true,
                    summaryOnly: true,
                    matchedChars: ALL_WORDS,
                    // The pattern also finds a word inside another one ("server" in "observer").
                    accepts: (text) => heldTerms(text, terms).length > 0,
                    all: true,
                    excludeAgents: true,
                    limit: SESSIONS_EACH,
                    signal,
                    ...(since ? { since } : {}),
                    ...(until ? { until } : {}),
                    // The session that asks holds the question itself.
                    ...(own ? { excludeSessions: [own] } : {}),
                })
            )
        );
        const hits = pages.flat();
        return {
            passages: hits.map((hit) => ({
                title: hit.title,
                text: hit.matchedText ?? hit.prompt ?? "",
                by: `you to ${hit.kind}`,
                at: hit.mtime.toISOString(),
                project: hit.project ?? null,
                url: null,
                command: toolCommand("ai", "sessions", "tail", hit.sessionId),
            })),
            scope: `${formatCount(hits.length, "session")} with one of the words`,
        };
    },
};
