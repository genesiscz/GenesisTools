import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { activeSessions, agentLastText, type SelectOptions } from "./active";
import { readWatchSource, type WatchSource } from "./source";
import {
    emptyWatchState,
    type WatchAgentView,
    type WatchEvent,
    type WatchOrigin,
    type WatchSessionMemory,
    type WatchSessionView,
    type WatchSourcePreference,
    type WatchState,
} from "./types";

const log = logger.child({ component: "ai:sessions-watch" });

function textHash(text: string): string {
    return text ? Bun.hash(text).toString(36) : "";
}

function memoryOf(view: WatchSessionView, tag: string): WatchSessionMemory {
    return {
        tag,
        state: view.state,
        textHash: textHash(view.lastText),
        questionKey: view.questionKey,
        live: view.live,
        agents: Object.fromEntries(view.agents.map((agent) => [agent.id, agent.status])),
        decisions: view.decisions.map((decision) => decision.id),
    };
}

/**
 * The events between the last tick and this one, and the memory after it. Pure: `agentText` reads a finished
 * sub-agent's last message. A session the memory does not know yet gets one `snapshot` row (the first tick of a new
 * watch) or one `joined` row (a session that became active later, or one a re-armed watch had not seen): that row
 * carries its state, its open decisions and its agents, so no other event repeats them.
 */
export function diffTick({
    state,
    views,
    now,
    fresh,
    agentText,
}: {
    state: WatchState;
    views: readonly WatchSessionView[];
    now: number;
    /** True on the first tick of a watch with no remembered state: new sessions are its snapshot. */
    fresh: boolean;
    agentText: (agent: WatchAgentView) => string;
}): { events: WatchEvent[]; state: WatchState } {
    const next: WatchState = { ...state, sessions: { ...state.sessions } };
    const events: WatchEvent[] = [];

    for (const view of views) {
        const known = next.sessions[view.sessionId];

        if (!known) {
            const tag = `S${next.nextTag}`;
            next.nextTag += 1;
            next.sessions[view.sessionId] = memoryOf(view, tag);
            events.push({ kind: fresh ? "snapshot" : "joined", at: now, tag, session: view });
            continue;
        }

        const event = (partial: Omit<WatchEvent, "at" | "tag" | "session">) =>
            events.push({ ...partial, at: now, tag: known.tag, session: view });
        const hash = textHash(view.lastText);

        if (
            view.state === "waiting-for-you" &&
            view.lastText &&
            (known.state !== view.state || hash !== known.textHash)
        ) {
            event({ kind: "turn-end", text: view.lastText });
        }

        if ((view.state === "question" || view.state === "permission") && view.questionKey !== known.questionKey) {
            event({ kind: view.state, text: view.question ?? view.lastText });
        }

        if (view.state === "stalled" && known.state !== "stalled") {
            event({ kind: "stalled" });
        }

        if (known.live && !view.live) {
            event({ kind: "ended" });
        }

        for (const agent of view.agents) {
            const before = known.agents[agent.id];

            if (!before) {
                event(
                    agent.status === "running"
                        ? { kind: "agent-start", agent }
                        : { kind: "agent-end", agent, text: agentText(agent) }
                );
            } else if (before === "running" && agent.status !== "running") {
                event({ kind: "agent-end", agent, text: agentText(agent) });
            } else if (before !== "running" && agent.status === "running") {
                event({ kind: "agent-start", agent });
            }
        }

        for (const decision of view.decisions) {
            if (!known.decisions.includes(decision.id)) {
                event({ kind: "decision", decision });
            }
        }

        next.sessions[view.sessionId] = memoryOf(view, known.tag);
    }

    return { events, state: next };
}

export function watchStatePath(stateId: string): string {
    const safe = stateId.replace(/[^\w.-]/g, "_");
    return join(toolDataDir("ai", "sessions-watch"), `${safe}.json`);
}

export function loadWatchState(path: string | undefined): { state: WatchState; fresh: boolean } {
    if (!path || !existsSync(path)) {
        return { state: emptyWatchState(), fresh: true };
    }

    try {
        const parsed = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }) as WatchState;
        if (parsed?.version === 1 && parsed.sessions) {
            return { state: parsed, fresh: false };
        }
    } catch (err) {
        log.warn({ err, path }, "watch state unreadable; starting a new one");
    }

    return { state: emptyWatchState(), fresh: true };
}

export interface RunWatchOptions extends Omit<SelectOptions, "now"> {
    stateId?: string;
    /** Event lines per flush; the rest wait for the next tick, none is dropped. */
    batch: number;
    tickMs: number;
    prefer: WatchSourcePreference;
    /** Stop after this long; 0 runs until the signal aborts. */
    untilMs: number;
    signal: AbortSignal;
    write: (events: WatchEvent[], meta: { origin: WatchOrigin; originChanged: boolean }) => void;
}

/** Hours of history the source must cover for a window of `sinceMs`. */
function sourceHours(sinceMs: number): number {
    return Math.max(1, sinceMs / 3_600_000);
}

/**
 * The watch loop. Each tick reads the session list (the widget's live roster when it runs, else a scan every 15 s),
 * builds the views of the selected sessions, turns the change into events and prints at most `batch` of them. With a
 * state id the memory is saved after each tick, so a re-armed watch prints no snapshot again, only the sessions it
 * has not seen.
 */
export async function runWatch(options: RunWatchOptions): Promise<void> {
    const path = options.stateId ? watchStatePath(options.stateId) : undefined;
    const loaded = loadWatchState(path);
    let state = loaded.state;
    let fresh = loaded.fresh;
    const queue: WatchEvent[] = [];
    const startedAt = Date.now();
    let scanned: { at: number; source: WatchSource } | undefined;
    let lastOrigin: WatchOrigin | undefined;

    log.debug({ path, fresh, sessions: Object.keys(state.sessions).length }, "sessions watch started");

    while (!options.signal.aborted) {
        const now = Date.now();
        let source: WatchSource;

        if (scanned && now - scanned.at < 15_000 && options.prefer !== "widget-roster") {
            source = scanned.source;
        } else {
            source = await readWatchSource({ hours: sourceHours(options.sinceMs), prefer: options.prefer });
            if (source.origin === "scan") {
                scanned = { at: now, source };
            }
        }

        const views = activeSessions({ ...options, source, now });
        const diff = diffTick({ state, views, now, fresh, agentText: (agent) => agentLastText(agent, now) });
        state = diff.state;
        fresh = false;
        queue.push(...diff.events);

        const originChanged = source.origin !== lastOrigin;
        lastOrigin = source.origin;
        const flushed = queue.splice(0, options.batch);

        if (flushed.length > 0 || originChanged) {
            options.write(flushed, { origin: source.origin, originChanged });
        }

        if (path) {
            atomicWriteFileSync(path, SafeJSON.stringify(state, { strict: true }));
        }

        if (options.untilMs > 0 && now - startedAt >= options.untilMs) {
            break;
        }

        await Bun.sleep(queue.length > 0 ? Math.min(1_000, options.tickMs) : options.tickMs);
    }
}
