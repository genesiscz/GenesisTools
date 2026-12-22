import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newestOwnPrompt } from "@genesiscz/utils/agent-sessions/session-backward";
import type { ScreenDialog } from "@genesiscz/utils/agents/dialogs/screen";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { activeSessions, agentLastText, closedSessions, decisionOutcome, type SelectOptions } from "./active";
import { screenDialog } from "./dialog";
import { readWatchSource, type WatchSource } from "./source";
import {
    emptyWatchState,
    isWatchStateId,
    RUN_STATE_PREFIX,
    type WatchAgentView,
    type WatchDecisionOutcome,
    type WatchDecisionView,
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
        turnStartedAt: view.turnStartedAt,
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
    decisionOutcome,
}: {
    state: WatchState;
    views: readonly WatchSessionView[];
    now: number;
    /** True on the first tick of a watch with no remembered state: new sessions are its snapshot. */
    fresh: boolean;
    agentText: (agent: WatchAgentView) => string;
    /** A decision of the log by id with how it stands now; a decision that stopped waiting is told with it. */
    decisionOutcome?: (id: string) => { decision: WatchDecisionView; outcome: WatchDecisionOutcome } | undefined;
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
        // A new turn opened: the prompt that opened it is read after the diff (`withPrompts`). Without one (a state file
        // from before, or a turn the transcript does not date) the session only says it works again.
        const prompted =
            known.turnStartedAt !== undefined &&
            view.turnStartedAt !== null &&
            view.turnStartedAt !== known.turnStartedAt;

        // Two turns in a row can end with the same reply ("Done."): the new turn start tells the second one apart.
        if (
            view.state === "waiting-for-you" &&
            view.lastText &&
            (known.state !== view.state || hash !== known.textHash || prompted)
        ) {
            event({ kind: "turn-end", text: view.lastText });
        }

        if ((view.state === "question" || view.state === "permission") && view.questionKey !== known.questionKey) {
            event({ kind: view.state, text: view.question ?? view.lastText });
        }

        if (view.state === "stalled" && known.state !== "stalled") {
            event({ kind: "stalled" });
        }

        if (view.state === "idle" && known.state !== "idle") {
            event({ kind: "idle" });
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

        const open = new Set(view.decisions.map((decision) => decision.id));
        for (const id of known.decisions) {
            const closed = open.has(id) ? undefined : decisionOutcome?.(id);
            if (closed) {
                event({ kind: "decision-closed", decision: closed.decision, outcome: closed.outcome });
            }
        }

        if (prompted) {
            event({ kind: "prompt" });
        } else if (view.state === "working" && known.state !== "working" && known.state !== "stalled") {
            event({ kind: "turn-start" });
        }

        next.sessions[view.sessionId] = memoryOf(view, known.tag);
    }

    return { events, state: next };
}

/** The checkpoint file of a state id; an id with another character is refused, never folded into another id's file. */
export function watchStatePath(stateId: string): string {
    if (!isWatchStateId(stateId)) {
        throw new Error(`--state-id takes letters, digits, "_", "." and "-" only, not "${stateId}"`);
    }

    if (stateId.startsWith(RUN_STATE_PREFIX)) {
        return join(tmpdir(), "genesis-tools-sessions-watch", `${stateId}.json`);
    }

    return join(toolDataDir("ai", "sessions-watch"), `${stateId}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One session's memory as the diff reads it; `turnStartedAt` may be absent (a file from before prompts). */
function isSessionMemory(value: unknown): value is WatchSessionMemory {
    return (
        isRecord(value) &&
        typeof value.tag === "string" &&
        typeof value.state === "string" &&
        typeof value.textHash === "string" &&
        (value.questionKey === null || typeof value.questionKey === "string") &&
        typeof value.live === "boolean" &&
        isRecord(value.agents) &&
        Array.isArray(value.decisions) &&
        value.decisions.every((id) => typeof id === "string") &&
        (value.turnStartedAt === undefined || value.turnStartedAt === null || typeof value.turnStartedAt === "number")
    );
}

/** A checkpoint whose counter is a positive whole number and whose entries the diff can read. */
function isWatchState(value: unknown): value is WatchState {
    return (
        isRecord(value) &&
        value.version === 1 &&
        typeof value.nextTag === "number" &&
        Number.isSafeInteger(value.nextTag) &&
        value.nextTag > 0 &&
        isRecord(value.sessions) &&
        Object.values(value.sessions).every(isSessionMemory) &&
        (value.pending === undefined || Array.isArray(value.pending))
    );
}

/** A saved event the renderers can print: its session has every field they read without a guard. */
function isStoredEvent(value: unknown): value is WatchEvent {
    if (!isRecord(value) || !isWatchEvent(value)) {
        return false;
    }

    const session: unknown = value.session;

    return (
        isRecord(session) &&
        typeof session.sessionId === "string" &&
        typeof session.state === "string" &&
        typeof session.lastAt === "number" &&
        Array.isArray(session.agents) &&
        session.agents.every(isRecord) &&
        Array.isArray(session.decisions) &&
        session.decisions.every(isRecord)
    );
}

export function loadWatchState(path: string | undefined): { state: WatchState; fresh: boolean } {
    if (!path || !existsSync(path)) {
        return { state: emptyWatchState(), fresh: true };
    }

    try {
        const parsed: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
        if (isWatchState(parsed)) {
            // An event that cannot be printed would fail every restart of this id: it is dropped, the memory stays.
            const pending = parsed.pending?.filter(isStoredEvent);

            if (pending && pending.length !== parsed.pending?.length) {
                log.warn(
                    { path, dropped: (parsed.pending?.length ?? 0) - pending.length },
                    "watch state: events dropped"
                );
            }

            return { state: pending ? { ...parsed, pending } : parsed, fresh: false };
        }

        log.warn({ path }, "watch state has another shape; starting a new one");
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
    /** Where the sessions come from; a test gives its own rows. */
    readSource?: typeof readWatchSource;
}

/**
 * The watch loop. Each tick reads the shared session roster (the widget's live roster when it runs, else a cold read
 * reused for 15 s), builds the views of the selected sessions and turns the change into events. The snapshot of a
 * new watch prints whole at once; later events print at most `batch` per flush, one flush a second, and the roster
 * is read again only once they are all out. With a state id the memory and the events not yet written are saved after
 * each flush, so a re-armed watch prints no snapshot again, only the sessions it has not seen and the events the last
 * one did not write.
 */
export async function runWatch(options: RunWatchOptions): Promise<void> {
    const path = options.stateId ? watchStatePath(options.stateId) : undefined;
    const loaded = loadWatchState(path);
    const { pending = [], ...remembered } = loaded.state;
    let state: WatchState = remembered;
    let fresh = loaded.fresh;
    // The checkpoint counted these as told when the last watch stopped before it wrote them: they go first.
    const queue: WatchEvent[] = [...pending];
    const startedAt = Date.now();
    const save = (): void => {
        if (path) {
            atomicWriteFileSync(path, SafeJSON.stringify({ ...state, pending: queue }, { strict: true }));
        }
    };
    const expired = (): boolean => options.untilMs > 0 && Date.now() - startedAt >= options.untilMs;
    let scanned: { at: number; source: WatchSource } | undefined;
    let lastOrigin: WatchOrigin | undefined;
    const dialogs = new Map<string, ScreenDialog | null>();

    log.debug({ path, fresh, sessions: Object.keys(state.sessions).length }, "sessions watch started");

    while (!options.signal.aborted) {
        const now = Date.now();
        let source: WatchSource;

        if (scanned && now - scanned.at < 15_000 && options.prefer !== "widget-roster") {
            source = scanned.source;
        } else {
            source = await (options.readSource ?? readWatchSource)({ prefer: options.prefer });
            if (source.origin === "scan") {
                scanned = { at: now, source };
            }
        }

        const views = activeSessions({ ...options, source, now });
        const shown = new Set(views.map((view) => view.sessionId));
        const gone = Object.entries(state.sessions)
            .filter(([sessionId, memory]) => memory.live && !shown.has(sessionId))
            .map(([sessionId]) => sessionId);
        const diff = diffTick({
            state,
            views: [...views, ...closedSessions({ ...options, source, now, sessionIds: gone })],
            now,
            fresh,
            agentText: (agent) => agentLastText(agent, now),
            decisionOutcome: (id) => decisionOutcome(id),
        });
        state = diff.state;
        fresh = false;
        await Promise.all([withScreenDialogs(diff.events, dialogs), withPrompts(diff.events)]);

        // Stopped while this tick read: its reader may be gone, so nothing is written. The checkpoint on disk still
        // holds the state before this tick, and the next watch finds the same changes again.
        if (options.signal.aborted) {
            return;
        }

        const snapshot = diff.events.filter((event) => event.kind === "snapshot");
        queue.push(...diff.events.filter((event) => event.kind !== "snapshot"));

        const originChanged = source.origin !== lastOrigin;
        lastOrigin = source.origin;
        const flushed = [...snapshot, ...queue.splice(0, options.batch)];

        if (flushed.length > 0 || originChanged) {
            options.write(flushed, { origin: source.origin, originChanged });
        }

        save();

        // The backlog drains before the roster is read again, so a busy tick never grows it.
        while (queue.length > 0 && !options.signal.aborted && !expired()) {
            await Bun.sleep(Math.min(1_000, options.tickMs));

            // Stopped during the wait: the last save still holds this batch, so the next watch writes it.
            if (options.signal.aborted) {
                return;
            }

            options.write(queue.splice(0, options.batch), { origin: source.origin, originChanged: false });
            save();
        }

        if (expired()) {
            break;
        }

        await Bun.sleep(Math.max(0, now + options.tickMs - Date.now()));
    }

    // --until ended the watch: the rest prints now. A watch that was stopped (a server drain, Ctrl+C) leaves them in
    // its checkpoint, so the watch that follows it writes them.
    if (!options.signal.aborted && queue.length > 0 && lastOrigin) {
        options.write(queue.splice(0), { origin: lastOrigin, originChanged: false });
        save();
    }
}

/**
 * A session the registry shows at a dialog gets the dialog off its screen (title, question, every option), read once
 * per dialog (`questionKey`), so the reader can answer it without opening the terminal.
 */
async function withScreenDialogs(events: WatchEvent[], cache: Map<string, ScreenDialog | null>): Promise<void> {
    for (const event of events) {
        const key = event.session.questionKey;
        const atDialog =
            event.kind === "permission" ||
            event.kind === "question" ||
            event.kind === "snapshot" ||
            event.kind === "joined";

        if (!atDialog || !key?.startsWith("registry:")) {
            continue;
        }

        // Two sessions can wait on a dialog with the same key (the same newest record time): each reads its own screen.
        const cacheKey = `${event.session.sessionId} ${key}`;
        if (!cache.has(cacheKey)) {
            cache.set(cacheKey, await screenDialog(event.session.sessionId));
        }

        const dialog = cache.get(cacheKey);
        if (dialog) {
            event.dialog = dialog;
        }
    }
}

/** How far from the turn's first record its prompt may be stamped (clocks of two writers). */
const PROMPT_SLACK_MS = 5_000;

/**
 * Whether the prompt stamped `promptAt` opened the turn that started at `openedAt`. An older prompt (a task result or
 * an agent's message opened the turn) and a newer one (the next turn already started) are not this turn's; neither is
 * a prompt without a time.
 */
export function promptOpensTurn(promptAt: number, openedAt: number | null): boolean {
    return (
        openedAt !== null &&
        Number.isFinite(promptAt) &&
        promptAt >= openedAt - PROMPT_SLACK_MS &&
        promptAt <= openedAt + PROMPT_SLACK_MS
    );
}

/** A `prompt` event gets the prompt in the user's own words (a harness delivery or a summary is skipped). */
async function withPrompts(events: WatchEvent[]): Promise<void> {
    await Promise.all(
        events
            .filter((event) => event.kind === "prompt")
            .map(async (event) => {
                try {
                    const prompt = await newestOwnPrompt({
                        kind: event.session.provider,
                        transcriptPath: event.session.filePath,
                    });
                    // The newest own prompt may belong to another turn: an older one (a task result or an agent's
                    // message opened this turn) or a newer one (the next turn started before this read). Only a prompt
                    // stamped at this turn's start is told; otherwise the session only says it works again.
                    const at = prompt?.at ? Date.parse(prompt.at) : Number.NaN;
                    if (prompt && promptOpensTurn(at, event.session.turnStartedAt)) {
                        event.text = prompt.text;
                        return;
                    }

                    event.kind = "turn-start";
                } catch (err) {
                    log.debug({ err, session: event.session.sessionId }, "the new prompt could not be read");
                }
            })
    );
}

/** One line of the watch's jsonl form: an event, or the source it reads when that changes. */
export type WatchStreamLine = { origin: WatchOrigin } | WatchEvent;

/** The jsonl lines of one flush: the same for the CLI's `--format jsonl` and the hub server's stream door. */
export function watchJsonlLines(
    events: readonly WatchEvent[],
    meta: { origin: WatchOrigin; originChanged: boolean }
): string[] {
    return [
        ...(meta.originChanged ? [SafeJSON.stringify({ origin: meta.origin }, { strict: true })] : []),
        ...events.map((event) => SafeJSON.stringify(event, { strict: true })),
    ];
}

/** A jsonl line back as an event or a source change; null for a line that is neither. */
export function parseWatchStreamLine(line: string): WatchStreamLine | null {
    try {
        const parsed: unknown = SafeJSON.parse(line, { strict: true });
        if (typeof parsed !== "object" || parsed === null) {
            return null;
        }

        if ("origin" in parsed && (parsed.origin === "widget-roster" || parsed.origin === "scan")) {
            return { origin: parsed.origin };
        }

        if (isWatchEvent(parsed)) {
            return parsed;
        }
    } catch (err) {
        log.debug({ err }, "unreadable watch stream line");
    }

    return null;
}

/** Our own stream door wrote the line; the check only keeps a line of another shape out. */
function isWatchEvent(value: object): value is WatchEvent {
    return (
        "kind" in value &&
        typeof value.kind === "string" &&
        "tag" in value &&
        typeof value.tag === "string" &&
        "session" in value &&
        typeof value.session === "object" &&
        value.session !== null
    );
}
