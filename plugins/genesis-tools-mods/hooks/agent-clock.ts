// When each agent loop of this session last did something: sent a model request, started or finished a tool call,
// ended a turn. The agents band shows the time since as `idle`, and the resume guard reads it to see whether a refused
// agent ran since. The age of the agent's prompt cache is a second time kept here: when it sent its last model request
// that a response with usage answered (`agentCallAt`). Fed by the engine events `register.tsx` hands every feature,
// so it also runs in a session nobody watches, where the band does not.
import type { Feature } from "./shared";

const lastActive = new Map<string, number>();
/** When each agent's model request now in flight was sent, by agent id. */
const stepStarts = new Map<string, number>();
/** When each agent sent its last model request that a real response answered, by agent id. */
const lastCalls = new Map<string, number>();

/** The clock the agent clock and the resume guard read; a test moves it. */
export const agentClockTime = { now: (): number => Date.now() };

/** The agent `agentId` did something at `at`; an earlier time than the one held changes nothing. */
export function noteAgentActive(agentId: string, at = agentClockTime.now()): void {
    if ((lastActive.get(agentId) ?? 0) < at) {
        lastActive.set(agentId, at);
    }
}

/** When the agent last did something since this module loaded; undefined when it did nothing since (a reload). */
export function agentActiveAt(agentId: string): number | undefined {
    return lastActive.get(agentId);
}

/**
 * The agent `agentId` sent at `at` a model request that a response with usage answered. The prompt cache lives 5
 * minutes from the last request that read or wrote it, so this, not a tool call that ended later or a turn end, is the
 * age of the agent's cache. A request the API never answered (a usage-limit stop) is no call.
 */
export function noteAgentCall(agentId: string, at = agentClockTime.now()): void {
    lastCalls.set(agentId, at);
}

/** When the agent last sent a model request that was answered, since this module loaded; undefined when unseen. */
export function agentCallAt(agentId: string): number | undefined {
    return lastCalls.get(agentId);
}

/** A test starts a different session. */
export function forgetAgentClock(): void {
    lastActive.clear();
    stepStarts.clear();
    lastCalls.clear();
}

/** Feeds the clock from every subagent's and teammate's loop; the main loop has no agent id and is not timed here. */
export const agentClock: Feature = {
    beforeTool(_host, e) {
        if (e.agentId !== undefined) {
            noteAgentActive(e.agentId);
        }

        return undefined;
    },
    async afterTool(_host, e) {
        if (e.agentId !== undefined) {
            noteAgentActive(e.agentId);
        }
    },
    async beforeStep(_host, e) {
        if (e.agentId !== undefined) {
            noteAgentActive(e.agentId);
            stepStarts.set(e.agentId, agentClockTime.now());
        }
    },
    afterStep(_host, e, usage) {
        noteAgentActive(e.agentId);
        const sentAt = stepStarts.get(e.agentId);
        stepStarts.delete(e.agentId);

        if (usage && usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens > 0) {
            noteAgentCall(e.agentId, sentAt);
        }
    },
    async afterTurn(_host, e) {
        if (e.agentId !== undefined) {
            noteAgentActive(e.agentId);
        }
    },
};
