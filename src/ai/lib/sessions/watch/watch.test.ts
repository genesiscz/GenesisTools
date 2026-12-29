import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentParent, AgentsTree } from "@app/hub/lib/agents/types";
import { SafeJSON } from "@genesiscz/utils/json";
import type { AgentSessionRow } from "../agent-session-rows";
import { closedSessions, isRunning, selectSessions, withProcess } from "./active";
import { watchRunSettings } from "./args";
import { eventLine, renderEvent } from "./format";
import type { WatchSource } from "./source";
import { emptyWatchState, type WatchAgentView, type WatchEvent, type WatchSessionView } from "./types";
import { diffTick, loadWatchState, promptOpensTurn, runWatch, watchStatePath } from "./watch";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const MIN = 60_000;

function row(sessionId: string, ageMin: number, over: Partial<AgentSessionRow> = {}): AgentSessionRow {
    return {
        provider: "claude",
        sessionId,
        title: `title ${sessionId}`,
        cwd: "/work/project",
        cwdShort: "project",
        project: "project",
        mtime: NOW - ageMin * MIN,
        model: null,
        account: "work",
        filePath: `/tmp/${sessionId}.jsonl`,
        ...over,
    } as AgentSessionRow;
}

function parent(sessionId: string, open: boolean): AgentParent {
    return {
        sessionId,
        provider: "claude",
        title: null,
        project: null,
        cwd: "/work/project",
        filePath: `/tmp/${sessionId}.jsonl`,
        model: null,
        account: null,
        startedAt: null,
        lastAt: new Date(NOW).toISOString(),
        live: false,
        open,
        children: [],
    };
}

function source(rows: AgentSessionRow[], parents: AgentParent[] = []): WatchSource {
    const tree: AgentsTree = { generatedAt: "", parents, orphans: [] };
    return { origin: "scan", rows, tree };
}

describe("selectSessions", () => {
    test("the window counts any record, and a live process is in whatever its age", () => {
        const picked = selectSessions(
            source([row("aaaaaa01", 5), row("bbbbbb02", 50), row("cccccc03", 300)], [parent("cccccc03", true)]),
            { sinceMs: 20 * MIN, now: NOW }
        );

        expect(picked.map(({ row }) => row.sessionId)).toEqual(["aaaaaa01", "cccccc03"]);
    });

    test("a session that only one reader sees running is in, and its exit is not reported", () => {
        const missedByScan = source([row("aaaaaa01", 300, { alive: true })], [parent("aaaaaa01", false)]);
        const picked = selectSessions(missedByScan, { sinceMs: 20 * MIN, now: NOW });

        expect(picked.map(({ row }) => row.sessionId)).toEqual(["aaaaaa01"]);
        expect(closedSessions({ source: missedByScan, sinceMs: 0, now: NOW, sessionIds: ["aaaaaa01"] })).toEqual([]);
        expect(isRunning({ row: row("bbbbbb02", 1, { alive: false }), parent: parent("bbbbbb02", false) })).toBe(false);
    });

    test("host and session filters", () => {
        const rows = [
            row("aaaaaa01", 1, { host: { kind: "t3", id: "thread" } }),
            row("bbbbbb02", 2),
            row("cccccc03", 3, { provider: "codex" }),
        ];

        const outsideT3 = selectSessions(source(rows), { sinceMs: 20 * MIN, now: NOW, excludeHosts: ["t3"] });
        expect(outsideT3.map(({ row }) => row.sessionId)).toEqual(["bbbbbb02", "cccccc03"]);

        const claudeOnly = selectSessions(source(rows), {
            sinceMs: 20 * MIN,
            now: NOW,
            providers: ["claude"],
            includeHosts: ["none"],
            excludeSessions: ["cccccc"],
        });
        expect(claudeOnly.map(({ row }) => row.sessionId)).toEqual(["bbbbbb02"]);
    });
});

function view(sessionId: string, over: Partial<WatchSessionView> = {}): WatchSessionView {
    return {
        sessionId,
        provider: "claude",
        title: "work-web",
        project: "project",
        branch: "main",
        account: "work",
        cwd: "/work/project",
        filePath: `/tmp/${sessionId}.jsonl`,
        host: null,
        live: true,
        lastAt: NOW,
        turnStartedAt: null,
        state: "working",
        lastText: "",
        question: null,
        questionKey: null,
        decisions: [],
        agents: [],
        ...over,
    };
}

function agent(id: string, status: WatchAgentView["status"]): WatchAgentView {
    return {
        id,
        name: null,
        description: "Review the diff",
        agentType: "general-purpose",
        model: "sonnet",
        status,
        startedAt: null,
        lastAt: new Date(NOW).toISOString(),
        filePath: `/tmp/${id}.jsonl`,
        provider: "claude",
    };
}

const decision = { id: "d_7_s1", number: 7, title: "Keep the cache?", recommended: "a", options: ["keep", "drop"] };

describe("diffTick", () => {
    const agentText = (a: WatchAgentView) => `result of ${a.id}`;

    test("a new watch prints one snapshot row per session and nothing else", () => {
        const { events, state } = diffTick({
            state: emptyWatchState(),
            views: [view("s1", { decisions: [decision], agents: [agent("a1", "running")] }), view("s2")],
            now: NOW,
            fresh: true,
            agentText,
        });

        expect(events.map((event) => [event.kind, event.tag])).toEqual([
            ["snapshot", "S1"],
            ["snapshot", "S2"],
        ]);
        expect(state.nextTag).toBe(3);
    });

    test("a re-armed watch prints no snapshot again, only a session it has not seen", () => {
        const first = diffTick({ state: emptyWatchState(), views: [view("s1")], now: NOW, fresh: true, agentText });
        const again = diffTick({
            state: first.state,
            views: [view("s1"), view("s3")],
            now: NOW + 1,
            fresh: false,
            agentText,
        });

        expect(again.events.map((event) => [event.kind, event.tag])).toEqual([["joined", "S2"]]);
    });

    test("turn ends, questions, decisions, sub-agent starts and ends, and the end of a process", () => {
        const first = diffTick({
            state: emptyWatchState(),
            views: [view("s1", { agents: [agent("a1", "running")] })],
            now: NOW,
            fresh: true,
            agentText,
        });
        const next = diffTick({
            state: first.state,
            views: [
                view("s1", {
                    state: "waiting-for-you",
                    lastText: "Done: the fix is in.",
                    live: false,
                    decisions: [decision],
                    agents: [agent("a1", "completed"), agent("a2", "running")],
                }),
            ],
            now: NOW + 1,
            fresh: false,
            agentText,
        });

        expect(next.events.map((event) => event.kind)).toEqual([
            "turn-end",
            "ended",
            "agent-end",
            "agent-start",
            "decision",
        ]);
        expect(next.events[2].text).toBe("result of a1");

        const quiet = diffTick({
            state: next.state,
            views: [
                view("s1", {
                    state: "waiting-for-you",
                    lastText: "Done: the fix is in.",
                    live: false,
                    decisions: [decision],
                    agents: [agent("a1", "completed"), agent("a2", "running")],
                }),
            ],
            now: NOW + 2,
            fresh: false,
            agentText,
        });
        expect(quiet.events).toEqual([]);
    });

    test("a permission dialog is one event per dialog", () => {
        const first = diffTick({ state: emptyWatchState(), views: [view("s1")], now: NOW, fresh: true, agentText });
        const asking = view("s1", { state: "permission", question: "Run rm?", questionKey: "call-1" });
        const once = diffTick({ state: first.state, views: [asking], now: NOW + 1, fresh: false, agentText });
        const twice = diffTick({ state: once.state, views: [asking], now: NOW + 2, fresh: false, agentText });

        expect(once.events.map((event) => [event.kind, event.text])).toEqual([["permission", "Run rm?"]]);
        expect(twice.events).toEqual([]);
    });
});

describe("eventLine", () => {
    test("a decision carries its session tag, so two sessions' DECISION 7 read apart", () => {
        const line = eventLine({ kind: "decision", at: NOW, tag: "S4", session: view("abcdef1234"), decision }, NOW);

        expect(line).toBe(
            "[S4 abcdef12 work-web · project @ main] decision: S4-D7 Keep the cache? (recommended a). a) keep; b) drop"
        );
    });

    test("one event is one line, whatever the reply holds", () => {
        const line = eventLine(
            { kind: "turn-end", at: NOW, tag: "S1", session: view("s1"), text: "First line\n\nSecond line" },
            NOW
        );

        expect(line.includes("\n")).toBe(false);
        expect(line).toContain("turn-end: First line");
    });
});

describe("withProcess", () => {
    test("a running or stalled turn with no process is closed, and it raises no stalled event", () => {
        const agentText = (a: WatchAgentView) => `result of ${a.id}`;
        expect(withProcess("stalled", false)).toBe("closed");
        expect(withProcess("working", false)).toBe("closed");
        expect(withProcess("waiting-for-you", false)).toBe("waiting-for-you");
        expect(withProcess("stalled", true)).toBe("stalled");

        const first = diffTick({ state: emptyWatchState(), views: [view("s1")], now: NOW, fresh: true, agentText });
        const next = diffTick({
            state: first.state,
            views: [view("s1", { live: false, state: "closed" })],
            now: NOW + 1,
            fresh: false,
            agentText,
        });

        expect(next.events.map((event) => event.kind)).toEqual(["ended"]);
    });
});

describe("renderEvent", () => {
    test("a plain block carries the whole reply under its head, and plain text has no color codes", () => {
        const reply = "First paragraph.\n\n- one\n- two";
        const event = { kind: "turn-end" as const, at: NOW, tag: "S2", session: view("abcdef1234"), text: reply };
        const block = renderEvent(event, { now: NOW, reply: "full", color: false });

        expect(block.split("\n")).toEqual([
            "[S2 abcdef12 work-web · project @ main] turn-end",
            "    First paragraph.",
            "",
            "    - one",
            "    - two",
        ]);
        expect(block.includes("\u001b[")).toBe(false);
        expect(renderEvent(event, { now: NOW, reply: "line", color: false })).toBe(eventLine(event, NOW));
        expect(renderEvent(event, { now: NOW, reply: "full", color: true })).toContain("\u001b[");
    });
});

describe("decisions that stop waiting, and turns that start", () => {
    test("an answered decision is told with its option and answer; a session that works again says so", () => {
        const agentText = (a: WatchAgentView) => `result of ${a.id}`;
        const asked = view("s1", { state: "waiting-for-you", decisions: [decision] });
        const first = diffTick({ state: emptyWatchState(), views: [asked], now: NOW, fresh: true, agentText });
        const outcome = { state: "answered", option: "b", answer: "drop it", via: "inbox" };
        const next = diffTick({
            state: first.state,
            views: [view("s1", { state: "working", decisions: [] })],
            now: NOW + 1,
            fresh: false,
            agentText,
            decisionOutcome: (id) => (id === decision.id ? { decision, outcome } : undefined),
        });

        expect(next.events.map((event) => event.kind)).toEqual(["decision-closed", "turn-start"]);
        expect(eventLine(next.events[0] as WatchEvent, NOW)).toBe(
            "[S1 s1 work-web · project @ main] decision-closed: S1-D7 Keep the cache?: answered, option b, via inbox. Last: drop it"
        );
    });
});

describe("prompts", () => {
    test("a new turn start is a prompt event; a state file from before records it first and tells nothing", () => {
        const agentText = (a: WatchAgentView) => `result of ${a.id}`;
        const waiting = view("s1", { state: "waiting-for-you", turnStartedAt: NOW - 60_000 });
        const first = diffTick({ state: emptyWatchState(), views: [waiting], now: NOW, fresh: true, agentText });
        const prompted = view("s1", { state: "working", turnStartedAt: NOW });
        const next = diffTick({ state: first.state, views: [prompted], now: NOW + 1, fresh: false, agentText });

        expect(next.events.map((event) => event.kind)).toEqual(["prompt"]);

        const old = { ...first.state, sessions: { s1: { ...first.state.sessions.s1, turnStartedAt: undefined } } };
        const quiet = diffTick({ state: old, views: [prompted], now: NOW + 1, fresh: false, agentText });
        expect(quiet.events.map((event) => event.kind)).toEqual(["turn-start"]);
    });
});

describe("turns, exits and checkpoints", () => {
    const agentText = (a: WatchAgentView) => `result of ${a.id}`;

    test("two turns in a row that end with the same reply are two turn ends; the same turn read again is none", () => {
        const done = (turnStartedAt: number) =>
            view("s1", { state: "waiting-for-you", lastText: "Done.", turnStartedAt });
        const first = diffTick({
            state: emptyWatchState(),
            views: [done(NOW - 60_000)],
            now: NOW,
            fresh: true,
            agentText,
        });
        const next = diffTick({
            state: first.state,
            views: [done(NOW - 1_000)],
            now: NOW + 1,
            fresh: false,
            agentText,
        });
        expect(next.events.map((event) => event.kind)).toEqual(["turn-end", "prompt"]);

        const same = diffTick({ state: next.state, views: [done(NOW - 1_000)], now: NOW + 2, fresh: false, agentText });
        expect(same.events).toEqual([]);
    });

    test("a session kept in only by its process is told as ended when the process closes, and only with proof", () => {
        const rows = [row("aaaaaa01", 90)];
        const options = { now: NOW, sinceMs: 20 * MIN, sessionIds: ["aaaaaa01"] };
        const gone = closedSessions({ ...options, source: source(rows, [parent("aaaaaa01", false)]) });
        expect(gone.map((entry) => [entry.sessionId, entry.live])).toEqual([["aaaaaa01", false]]);

        const before = diffTick({
            state: emptyWatchState(),
            views: [view("aaaaaa01", { live: true })],
            now: NOW,
            fresh: true,
            agentText,
        });
        const after = diffTick({ state: before.state, views: gone, now: NOW + 1, fresh: false, agentText });
        expect(after.events.map((event) => event.kind)).toContain("ended");

        // Still open, gone from the roster, or left out by a filter: no proof of an exit.
        expect(closedSessions({ ...options, source: source(rows, [parent("aaaaaa01", true)]) })).toEqual([]);
        expect(closedSessions({ ...options, source: source([], []) })).toEqual([]);
        expect(closedSessions({ ...options, source: source(rows, []) })).toEqual([]);
        expect(
            closedSessions({ ...options, providers: ["codex"], source: source(rows, [parent("aaaaaa01", false)]) })
        ).toEqual([]);
    });

    test("a state id names its own checkpoint, and a checkpoint the diff cannot read starts a new watch", () => {
        expect(() => watchStatePath("work/a")).toThrow("--state-id");
        expect(watchStatePath("work_a").endsWith("work_a.json")).toBe(true);

        const file = join(mkdtempSync(join(tmpdir(), "gt-watch-state-")), "state.json");
        writeFileSync(file, SafeJSON.stringify({ version: 1, sessions: {} }, { strict: true }));
        expect(loadWatchState(file)).toMatchObject({ fresh: true, state: { nextTag: 1 } });

        const memory = {
            tag: "S1",
            state: "working",
            textHash: "",
            questionKey: null,
            live: true,
            agents: {},
            decisions: [],
        };
        writeFileSync(file, SafeJSON.stringify({ version: 1, nextTag: 2, sessions: { s1: memory } }, { strict: true }));
        expect(loadWatchState(file)).toMatchObject({ fresh: false, state: { nextTag: 2 } });

        writeFileSync(
            file,
            SafeJSON.stringify({ version: 1, nextTag: 2, sessions: { s1: { tag: "S1" } } }, { strict: true })
        );
        expect(loadWatchState(file).fresh).toBe(true);

        // A saved event the renderers cannot print is dropped, so one bad entry cannot stop every later start.
        const good: WatchEvent = { kind: "ended", at: 1, tag: "S1", session: view("s1") };
        const bad = { kind: "ended", at: 1, tag: "S1", session: {} };
        writeFileSync(
            file,
            SafeJSON.stringify(
                { version: 1, nextTag: 2, sessions: { s1: memory }, pending: [bad, good] },
                { strict: true }
            )
        );
        const loaded = loadWatchState(file);
        expect(loaded.fresh).toBe(false);
        expect(loaded.state.pending).toEqual([good]);
    });

    test("a watch that is stopped between two flushes leaves the batch it did not write in its checkpoint", async () => {
        const path = watchStatePath("stopped-between-flushes");
        const events = ["s1", "s2", "s3"].map(
            (id): WatchEvent => ({ kind: "ended", at: 1, tag: id, session: view(id) })
        );
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(
            path,
            SafeJSON.stringify({ version: 1, nextTag: 4, sessions: {}, pending: events }, { strict: true })
        );

        const stop = new AbortController();
        const told: string[] = [];
        await runWatch({
            stateId: "stopped-between-flushes",
            batch: 1,
            tickMs: 40,
            prefer: "scan",
            untilMs: 0,
            sinceMs: 20 * MIN,
            signal: stop.signal,
            readSource: async () => source([]),
            write: (written) => {
                told.push(...written.map((event) => event.tag));
                setTimeout(() => stop.abort(), 5);
            },
        });

        expect(told).toEqual(["s1"]);
        expect(loadWatchState(path).state.pending?.map((event) => event.tag)).toEqual(["s2", "s3"]);
    });

    test("a watch that is stopped while it reads the roster tells nothing and leaves its checkpoint alone", async () => {
        const path = watchStatePath("stopped-while-reading");
        const pending: WatchEvent[] = [{ kind: "ended", at: 1, tag: "s1", session: view("s1") }];
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, SafeJSON.stringify({ version: 1, nextTag: 2, sessions: {}, pending }, { strict: true }));

        const stop = new AbortController();
        const told: string[] = [];
        await runWatch({
            stateId: "stopped-while-reading",
            batch: 1,
            tickMs: 40,
            prefer: "scan",
            untilMs: 0,
            sinceMs: 20 * MIN,
            signal: stop.signal,
            readSource: async () => {
                stop.abort();
                return source([row("aaaaaa01", 1)]);
            },
            write: (written) => {
                told.push(...written.map((event) => event.tag));
            },
        });

        expect(told).toEqual([]);
        expect(loadWatchState(path).state).toMatchObject({ nextTag: 2, sessions: {}, pending });
    });

    test("--until and --state-id refuse a value they cannot read instead of running without an end", () => {
        expect(() => watchRunSettings({ until: "30x" })).toThrow("--until");
        expect(() => watchRunSettings({ until: "0s" })).toThrow("--until");
        expect(watchRunSettings({ until: "30s" }).untilMs).toBe(30_000);
        expect(watchRunSettings({ until: "1500ms" }).untilMs).toBe(1_500);
        expect(() => watchRunSettings({ until: "0ms" })).toThrow("--until");
        expect(watchRunSettings({}).untilMs).toBe(0);
        expect(() => watchRunSettings({ stateId: "work/a" })).toThrow("--state-id");
    });

    test("a prompt is told only for the turn it opened", () => {
        expect(promptOpensTurn(NOW - 1_000, NOW)).toBe(true);
        expect(promptOpensTurn(NOW + 60_000, NOW)).toBe(false);
        expect(promptOpensTurn(NOW - 60_000, NOW)).toBe(false);
        expect(promptOpensTurn(Number.NaN, NOW)).toBe(false);
        expect(promptOpensTurn(NOW, null)).toBe(false);
    });
});
