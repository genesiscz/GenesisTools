import { expect, test } from "bun:test";
import {
    cancelPlannedQuit,
    notePlannedQuit,
    PLANNED_QUIT_TTL_MS,
    takePlannedQuit,
} from "@genesiscz/utils/ai/live-sessions/planned-quit";
import { claudeLaunch } from "@genesiscz/utils/ai/providers/plugins/anthropic-sub/harness-launch";
import { claudePromptOf } from "@genesiscz/utils/ai/providers/plugins/anthropic-sub/harness-prompt";
import type { SessionCmuxRefs } from "@genesiscz/utils/cmux/session-refs";
import type { ProcessEntry } from "@genesiscz/utils/process/processes";
import { isShellProgram, programName } from "@genesiscz/utils/shell/programs";
import type { TmuxListing, TmuxPaneInfo } from "@genesiscz/utils/tmux/sessions";
import {
    type AdoptedSession,
    closeSession,
    type ListedWorkspace,
    readTurnLookup,
    recordedSessionFor,
    recordedSessionIdOf,
    type SessionCloseIO,
    surfaceTarget,
    type TurnLookup,
    tmuxExitTarget,
} from "./session-close";
import {
    confirmedPlans,
    distinctPlans,
    inspectRestart,
    leftDown,
    namesSession,
    type RestartIO,
    type RestartPlan,
    type RestartReason,
    type RestartWarning,
    type RunningItem,
    restartSession,
    selectRestartPlans,
} from "./session-restart";
import { openSessions, type SessionCreatedRecord, SessionNameBusyError, type SessionRecordLine } from "./session-store";
import {
    runShellLine,
    type SessionTerminal,
    type SessionTerminalDeps,
    sessionTerminal,
    tmuxKeyName,
} from "./session-terminal";
import { type ShellAfterQuit, shellLeftAfterQuit } from "./tab-process";

function created(overrides: Partial<SessionCreatedRecord> = {}): SessionCreatedRecord {
    return {
        type: "created",
        name: "codex-app-ab12cd",
        agent: "codex",
        account: "side",
        model: null,
        cwd: "/repo/app",
        window: "window:1",
        workspace: "workspace:9",
        surface: "surface:8",
        workspaceId: "W9",
        surfaceId: "S8",
        tmuxSession: null,
        pidFile: "/state/sessions/codex-app-ab12cd.pid",
        command: "tools codex run side",
        createdAt: "2026-10-08T17:00:00.000Z",
        createdBy: "agents-new",
        ...overrides,
    };
}

interface Fake {
    io: SessionCloseIO;
    calls: string[];
    lines: SessionRecordLine[];
}

function fake(input: {
    lines?: SessionRecordLine[];
    workspaces?: ListedWorkspace[];
    caller?: string;
    turn?: TurnLookup | null;
    /** How many `agentRunning` checks answer true before the agent is gone. */
    runningChecks?: number;
    adoptable?: AdoptedSession | null;
    /** The other agent running on the adopted session's tty, if any. */
    otherAgent?: string | null;
    /** What cmux lists now; called once per listing, so a test can renumber refs mid-close. */
    listing?: (call: number) => ListedWorkspace[];
    /**
     * The UUID cmux lists for a surface UUID (or an old record's ref), per lookup; defaults to the listed
     * surfaces, whose UUIDs are `uuids`, then `S<n>` for `surface:<n>`.
     */
    surfaceUuid?: (surface: string, call: number) => string | null;
    /** Fixed UUIDs of listed surfaces, by ref. */
    uuids?: Record<string, string>;
    /** The exit command and the workspace close THROW: a refusal test fails loudly if it reaches them. */
    forbidIrreversible?: boolean;
    /** The tmux pane listing per lookup; defaults to the record's own pane on its pane tty. */
    tmuxPanes?: (session: string, call: number) => TmuxListing<TmuxPaneInfo>;
    killTmux?: { ok: true } | { ok: false; reason: string };
}): Fake {
    const calls: string[] = [];
    const lines = [...(input.lines ?? [created()])];
    let workspaces = input.workspaces ?? [{ ref: "workspace:9", id: "W9", cwd: "/repo/app" }];
    let surfaces = new Set(["surface:8", "surface:21"]);
    let listings = 0;
    let lookups = 0;
    let paneLookups = 0;
    const uuidOf = (ref: string) => input.uuids?.[ref] ?? `S${ref.split(":")[1]}`;
    const forbid = (step: string) => {
        if (input.forbidIrreversible) {
            throw new Error(`${step} must not run`);
        }
    };
    let running = input.runningChecks ?? 2;
    let clock = 0;
    const io: SessionCloseIO = {
        store: {
            read: () => [...lines],
            append: (line) => {
                lines.push(line);
            },
            pidFile: (name) => `/state/sessions/${name}.pid`,
            reserve: (_name, fn) => fn(),
        },
        listWorkspaces: async () => {
            listings += 1;
            return input.listing ? input.listing(listings) : workspaces;
        },
        adopt: async (query) => {
            calls.push(`adopt ${query}`);
            return input.adoptable ?? null;
        },
        otherAgentOnTty: async () => input.otherAgent ?? null,
        surfaceId: async (surface) => {
            lookups += 1;

            if (input.surfaceUuid) {
                return input.surfaceUuid(surface, lookups);
            }

            const byUuid = [...surfaces].map(uuidOf).find((uuid) => uuid.toLowerCase() === surface.toLowerCase());
            return byUuid ?? (surfaces.has(surface) ? uuidOf(surface) : null);
        },
        closeSurface: async (surface) => {
            calls.push(`close-surface ${surface}`);
            forbid("the surface close");
            surfaces = new Set([...surfaces].filter((entry) => entry !== surface && uuidOf(entry) !== surface));
        },
        callerWorkspaceId: () => input.caller,
        turnState: async () =>
            input.turn === undefined
                ? { kind: "read", sessionId: "s-1", state: "AWAITING-INPUT", error: null }
                : input.turn,
        sendExit: async (_record, text) => {
            calls.push(`exit ${text}`);
            forbid("the exit command");
        },
        agentRunning: async () => {
            running -= 1;
            return running >= 0;
        },
        closeWorkspace: async (workspace, _window, force) => {
            calls.push(force ? `close ${workspace} --force` : `close ${workspace}`);
            forbid("the workspace close");
            workspaces = workspaces.filter((entry) => entry.ref !== workspace && entry.id !== workspace);
        },
        killTmux: async (session) => {
            calls.push(`kill ${session}`);
            forbid("the tmux kill");
            return input.killTmux ?? { ok: true };
        },
        tmuxPanes: async (session) => {
            paneLookups += 1;

            if (input.tmuxPanes) {
                return input.tmuxPanes(session, paneLookups);
            }

            return {
                ok: true,
                items: [{ pane: "%41", session, tty: "/dev/ttys041", sessionCreatedMs: 0, visible: true }],
            };
        },
        sleep: async (ms) => {
            clock += ms;
        },
        now: () => clock,
    };

    return { io, calls, lines };
}

test("a recorded session quits its agent with the agent's own command, then its workspace closes", async () => {
    const { io, calls, lines } = fake({ runningChecks: 3 });
    const report = await closeSession("codex-app", { graceMs: 10_000 }, io);

    expect(report).toMatchObject({
        session: "codex-app-ab12cd",
        outcome: "closed",
        reason: null,
        sessionId: "s-1",
        steps: { exitSent: true, agentExited: true, workspaceClosed: true, tmuxKilled: false },
    });
    // The workspace closes by its UUID: the ref in the record is from the cmux run that wrote it.
    expect(calls).toEqual(["exit /quit", "close W9"]);
    expect(openSessions(lines)).toEqual([]);
});

test("no record, the caller's own workspace, a moved ref and a running turn are refused", async () => {
    expect((await closeSession("nobody", { graceMs: 0 }, fake({}).io)).reason).toBe("not-found");
    expect((await closeSession("workspace:4", { graceMs: 0 }, fake({}).io)).reason).toBe("not-recorded");

    const own = fake({ caller: "W9" });
    const ownReport = await closeSession("codex-app-ab12cd", { graceMs: 0, force: true }, own.io);
    expect(ownReport.reason).toBe("own-workspace");
    expect(own.calls).toEqual([]);

    // After a relaunch "workspace:9" names another workspace. The record is found by its UUIDs: its surface
    // still runs the agent, so the agent quits there, and the workspace at the old ref is never closed.
    const moved = fake({ workspaces: [{ ref: "workspace:9", id: "W-OTHER", cwd: "/repo/app" }], runningChecks: 1 });
    await closeSession("codex-app-ab12cd", { graceMs: 1_000 }, moved.io);
    expect(moved.calls.filter((call) => call.startsWith("close "))).toEqual([]);

    const busy = fake({ turn: { kind: "read", sessionId: "s-1", state: "RUNNING", error: null } });
    const busyReport = await closeSession("codex-app-ab12cd", { graceMs: 0 }, busy.io);
    expect(busyReport.reason).toBe("turn-running");
    expect(busyReport.notes[0]).toContain("tools codex wait s-1");
    expect(busy.calls).toEqual([]);

    const stalled = fake({ turn: { kind: "read", sessionId: "s-1", state: "STALLED", error: null } });
    const stalledReport = await closeSession("codex-app-ab12cd", { graceMs: 0 }, stalled.io);
    expect(stalledReport.reason).toBe("turn-running");
    expect(stalledReport.notes[0]).toContain("stalled");
    expect(stalled.calls).toEqual([]);
});

test("an agent that does not quit leaves the workspace open and the record open, unless --force", async () => {
    const stuck = fake({ runningChecks: 1_000 });
    const report = await closeSession("codex-app-ab12cd", { graceMs: 2_000 }, stuck.io);

    expect(report).toMatchObject({ outcome: "partial", reason: "agent-still-running" });
    expect(stuck.calls).toEqual(["exit /quit"]);
    expect(openSessions(stuck.lines)).toHaveLength(1);

    const forced = fake({ runningChecks: 1_000 });
    expect((await closeSession("codex-app-ab12cd", { graceMs: 2_000, force: true }, forced.io)).outcome).toBe("closed");
    // cmux refuses to close a workspace with a live process unless it gets --force too.
    expect(forced.calls).toContain("close W9 --force");
});

test("a dry run plans and touches nothing, and tmux stays unless --kill-tmux", async () => {
    const dry = fake({});
    expect((await closeSession("codex-app-ab12cd", { graceMs: 0, dryRun: true }, dry.io)).outcome).toBe("planned");
    expect(dry.calls).toEqual([]);

    const tmux = [created({ tmuxSession: "cmux-app-ab12cd" })];
    const kept = await closeSession("codex-app-ab12cd", { graceMs: 1_000 }, fake({ lines: tmux }).io);
    expect(kept.notes.join(" ")).toContain("tmux session cmux-app-ab12cd stays");

    const killed = fake({ lines: tmux });
    await closeSession("codex-app-ab12cd", { graceMs: 1_000, killTmux: true }, killed.io);
    expect(killed.calls).toContain("kill cmux-app-ab12cd");
});
// 2026-10-14: a Codex worker started from a Claude tab left the newest journal line on that tab. Adopting it, close
// saw no Codex running, skipped the exit, and would have closed the Claude tab.
test("a tab that runs another agent than the adopted journal line names is never closed", async () => {
    const workerLine: AdoptedSession = {
        ...created({ name: "019a0000-0000-7000-8000-00000000c0de", surface: "surface:21", pidFile: "" }),
        createdBy: "adopted",
        surfaceId: "S21",
        sessionId: "019a0000-0000-7000-8000-00000000c0de",
        tty: "ttys009",
    };
    const { io, calls } = fake({ adoptable: workerLine, otherAgent: "claude", forbidIrreversible: true });
    const report = await closeSession("019a0000", { graceMs: 0, force: true }, io);

    expect(report).toMatchObject({ outcome: "refused", reason: "other-agent" });
    expect(report.notes[0]).toContain("runs claude, not codex 019a0000");
    expect(calls).toEqual(["adopt 019a0000"]);
});

test("an agent session agents new did not open is adopted: the agent quits, only its surface closes, nothing is recorded", async () => {
    const adoptable: AdoptedSession = {
        ...created({
            name: "0199aa11-2222-7333-8444-555566667777",
            agent: "grok",
            workspace: "workspace:3",
            surface: "surface:21",
            workspaceId: "W3",
            pidFile: "",
        }),
        createdBy: "adopted",
        surfaceId: "S21",
        sessionId: "0199aa11-2222-7333-8444-555566667777",
        tty: "ttys009",
    };
    const { io, calls, lines } = fake({ adoptable, runningChecks: 2, caller: "W3" });
    const report = await closeSession("0199aa11", { graceMs: 5_000 }, io);

    expect(report).toMatchObject({
        adopted: true,
        agent: "grok",
        outcome: "closed",
        sessionId: "s-1",
        steps: { exitSent: true, agentExited: true, workspaceClosed: true },
    });
    // The close names the surface UUID adoption verified, so a renumbered ref can never be what closes.
    expect(calls).toEqual(["adopt 0199aa11", "exit /exit", "close-surface S21"]);
    expect(lines.filter((line) => line.type === "closed")).toEqual([]);
});

function adoptedGrok(): AdoptedSession {
    return {
        ...created({
            name: "0199ee55-0000-7000-8000-000000000005",
            agent: "grok",
            workspace: "workspace:3",
            surface: "surface:21",
            workspaceId: "W3",
            pidFile: "",
        }),
        createdBy: "adopted",
        sessionId: "0199ee55-0000-7000-8000-000000000005",
        surfaceId: "S21",
        tty: "ttys012",
    };
}

test("an adopted surface ref that names another surface after adoption gets no exit and no close, even with --force", async () => {
    // cmux restarts during the turn check: lookup 1 (the first check) still sees S21, lookup 2 (before the exit) does not.
    for (const force of [false, true]) {
        const restarted = fake({
            adoptable: adoptedGrok(),
            surfaceUuid: (_surface, call) => (call === 1 ? "S21" : "S-OTHER"),
            forbidIrreversible: true,
        });
        const report = await closeSession("0199ee55", { graceMs: 1_000, force }, restarted.io);

        expect(report).toMatchObject({ adopted: true, outcome: "refused", reason: "workspace-moved" });
        expect(report.steps.exitSent).toBe(false);
        expect(restarted.calls).toEqual(["adopt 0199ee55"]);
    }

    // A restart during the exit grace: the agent quit, but the ref now names another terminal, which stays open.
    const duringGrace = fake({
        adoptable: adoptedGrok(),
        surfaceUuid: (_surface, call) => (call <= 2 ? "S21" : "S-OTHER"),
        runningChecks: 1,
    });
    const graceReport = await closeSession("0199ee55", { graceMs: 1_000 }, duringGrace.io);

    expect(graceReport).toMatchObject({ outcome: "refused", reason: "workspace-moved" });
    expect(duringGrace.calls).toEqual(["adopt 0199ee55", "exit /exit"]);

    // The surface is gone by the time of the check: nothing to do, nothing typed anywhere.
    const gone = fake({ adoptable: adoptedGrok(), surfaceUuid: () => null, forbidIrreversible: true });
    expect((await closeSession("0199ee55", { graceMs: 0 }, gone.io)).reason).toBe("not-found");
});

test("an adopted session whose surface UUID holds through every check closes by that UUID", async () => {
    const steady = fake({ adoptable: adoptedGrok(), runningChecks: 1 });
    const report = await closeSession("0199ee55", { graceMs: 1_000 }, steady.io);

    expect(report).toMatchObject({ outcome: "closed", reason: null, steps: { exitSent: true, workspaceClosed: true } });
    expect(steady.calls).toEqual(["adopt 0199ee55", "exit /exit", "close-surface S21"]);
});

test("the exit command and the close target the surface UUID; only a record without one names its ref", () => {
    expect(surfaceTarget(adoptedGrok())).toBe("S21");
    expect(surfaceTarget(created())).toBe("S8");
    expect(surfaceTarget(created({ surfaceId: undefined }))).toBe("surface:8");
});

test("a live session belongs to the open record holding its surface UUID, never to one holding only its old ref", () => {
    const open = [
        created({ surface: "surface:8", surfaceId: "S8" }),
        created({ name: "legacy", surfaceId: undefined }),
    ];

    expect(recordedSessionFor(open, "s8")?.name).toBe("codex-app-ab12cd");
    // After a restart a new surface took `surface:8`: the stale record does not claim (and hide) it.
    expect(recordedSessionFor(open, "S-NEW")).toBeUndefined();
});

test("adoption runs only when no record matches, and a refused adopt leaves the bare-workspace rule in place", async () => {
    const recorded = fake({ runningChecks: 0 });
    await closeSession("codex-app", { graceMs: 0 }, recorded.io);
    expect(recorded.calls.some((call) => call.startsWith("adopt"))).toBe(false);

    const nothing = fake({ adoptable: null });
    const report = await closeSession("workspace:4", { graceMs: 0 }, nothing.io);
    expect(report.reason).toBe("not-recorded");
    expect(nothing.calls).toEqual(["adopt workspace:4"]);
});

test("a session id whose surface agents new recorded closes as the recorded session", async () => {
    const adoptable: AdoptedSession = {
        ...created({ name: "0199bb22-0000-7000-8000-000000000001", surface: "surface:8", pidFile: "" }),
        createdBy: "adopted",
        surfaceId: "S8",
        sessionId: "0199bb22-0000-7000-8000-000000000001",
        tty: "ttys010",
    };
    const { io, calls } = fake({ adoptable, runningChecks: 1 });
    const report = await closeSession("0199bb22", { graceMs: 5_000 }, io);

    expect(report).toMatchObject({ adopted: false, session: "codex-app-ab12cd", outcome: "closed" });
    expect(calls).toContain("close W9");
});

test("a recorded session whose UUIDs match closes even after its shell changed folder", async () => {
    const drifted = fake({ workspaces: [{ ref: "workspace:9", id: "w9", cwd: "/repo/app/sub" }], runningChecks: 1 });
    const report = await closeSession("codex-app-ab12cd", { graceMs: 1_000 }, drifted.io);

    expect(report).toMatchObject({ outcome: "closed", reason: null });
    expect(drifted.calls).toEqual(["exit /quit", "close w9"]);
});

test("a record without cmux UUIDs is never acted on without --force, and --force still closes it", async () => {
    const legacy = [created({ workspaceId: undefined, surfaceId: undefined })];
    const refused = fake({ lines: legacy, forbidIrreversible: true });
    const report = await closeSession("codex-app-ab12cd", { graceMs: 0 }, refused.io);

    expect(report.reason).toBe("identity-unknown");
    expect(report.notes[0]).toContain("pass --force");
    expect(refused.calls).toEqual([]);

    const forced = fake({ lines: legacy, runningChecks: 1 });
    expect((await closeSession("codex-app-ab12cd", { graceMs: 1_000, force: true }, forced.io)).outcome).toBe("closed");
    expect(forced.calls).toEqual(["exit /quit", "close W9 --force"]);
});

test("a renumbered surface ref is refused before the exit command is typed into it", async () => {
    const other = fake({ surfaceUuid: () => "S-OTHER", forbidIrreversible: true });
    expect((await closeSession("codex-app-ab12cd", { graceMs: 0 }, other.io)).reason).toBe("workspace-moved");
    expect(other.calls).toEqual([]);

    // cmux restarts between the first check and the exit: the second lookup already names another surface.
    const restarted = fake({
        surfaceUuid: (_surface, call) => (call === 1 ? "S8" : "S-OTHER"),
        forbidIrreversible: true,
    });
    const report = await closeSession("codex-app-ab12cd", { graceMs: 0 }, restarted.io);
    expect(report.reason).toBe("workspace-moved");
    expect(report.steps.exitSent).toBe(false);
    expect(restarted.calls).toEqual([]);
});

test("a workspace that is no longer listed by its UUID after the exit is not closed", async () => {
    const own = { ref: "workspace:9", id: "W9", cwd: "/repo/app" };
    const swapped = fake({
        // Listings 1 to 3: the first look, the identity check, the check before the exit. The fourth is before the close.
        listing: (call) => (call <= 3 ? [own] : [{ ...own, id: "W-OTHER" }]),
        runningChecks: 1,
    });
    const report = await closeSession("codex-app-ab12cd", { graceMs: 1_000 }, swapped.io);

    expect(report).toMatchObject({ outcome: "refused", reason: "workspace-moved" });
    expect(report.steps.exitSent).toBe(true);
    expect(swapped.calls).toEqual(["exit /quit"]);
});

test("an adopted session on a stale record's surface ref but another surface UUID closes as adopted, not as the record", async () => {
    const adoptable: AdoptedSession = {
        ...created({
            name: "0199dd44-0000-7000-8000-000000000004",
            surface: "surface:8",
            pidFile: "",
        }),
        createdBy: "adopted",
        surfaceId: "S-NEW",
        sessionId: "0199dd44-0000-7000-8000-000000000004",
        tty: "ttys011",
    };
    // cmux lists the new surface (UUID S-NEW) at the stale record's ref.
    const { io, calls } = fake({ adoptable, runningChecks: 1, uuids: { "surface:8": "S-NEW" } });
    const report = await closeSession("0199dd44", { graceMs: 5_000 }, io);

    expect(report).toMatchObject({ adopted: true, outcome: "closed" });
    expect(calls).toContain("close-surface S-NEW");
    expect(calls.filter((call) => call.startsWith("close "))).toEqual([]);
});

function journal(overrides: Partial<SessionCmuxRefs> & { sessionId: string; at: number }): SessionCmuxRefs {
    return {
        workspaceId: null,
        surfaceId: null,
        workspaceRef: null,
        paneRef: null,
        surfaceRef: null,
        windowRef: null,
        tmuxPane: null,
        cwd: "/repo/app",
        ...overrides,
    };
}

test("a --via-tmux session's agent is found by its tmux pane, never by the surface the caller ran in", () => {
    const start = Date.parse("2026-10-08T17:00:00.000Z");
    const record = created({ tmuxSession: "cmux-app-ab12cd" });
    const refs = [
        // The caller's own agent, in the caller's surface: never the tmux agent.
        journal({ sessionId: "caller", at: start + 5_000, surfaceId: "S-CALLER", surfaceRef: "surface:2" }),
        journal({ sessionId: "tmux-agent", at: start + 1_000, tmuxPane: "%41" }),
        journal({ sessionId: "other-tmux", at: start + 9_000, tmuxPane: "%77" }),
    ];

    expect(recordedSessionIdOf({ record, refs, tmuxPanes: ["%41"] })).toBe("tmux-agent");
    expect(recordedSessionIdOf({ record, refs, tmuxPanes: [] })).toBeNull();
});

test("a surface session is found by its surface UUID, and an entry from before it started does not count", () => {
    const start = Date.parse("2026-10-08T17:00:00.000Z");
    const refs = [
        journal({ sessionId: "earlier", at: start - 120_000, surfaceId: "S8", surfaceRef: "surface:8" }),
        journal({ sessionId: "agent", at: start + 2_000, surfaceId: "s8", surfaceRef: "surface:8" }),
        journal({ sessionId: "renumbered", at: start + 4_000, surfaceId: "S-OTHER", surfaceRef: "surface:8" }),
    ];

    expect(recordedSessionIdOf({ record: created(), refs, tmuxPanes: [] })).toBe("agent");
    // Without its UUID the record names its tab only by a ref, and after a relaunch "surface:8" is another
    // tab (here a different agent): nothing is joined, so nothing can be closed by mistake.
    expect(recordedSessionIdOf({ record: created({ surfaceId: undefined }), refs, tmuxPanes: [] })).toBeNull();
});

test("a turn state that could not be read refuses like a running turn, and --force still closes", async () => {
    const unreadable = {
        kind: "unreadable" as const,
        sessionId: null,
        detail: "tmux list-panes did not answer within 10 s",
    };
    const refused = fake({
        lines: [created({ tmuxSession: "cmux-app-ab12cd" })],
        turn: unreadable,
        forbidIrreversible: true,
    });
    const report = await closeSession("codex-app-ab12cd", { graceMs: 0 }, refused.io);

    expect(report).toMatchObject({ outcome: "refused", reason: "turn-running", turnState: "UNREADABLE" });
    expect(report.notes[0]).toContain("did not answer");
    expect(refused.calls).toEqual([]);

    const forced = fake({ lines: [created({ tmuxSession: "cmux-app-ab12cd" })], turn: unreadable, runningChecks: 1 });
    expect((await closeSession("codex-app-ab12cd", { graceMs: 1_000, force: true }, forced.io)).outcome).toBe("closed");
    expect(forced.calls).toContain("exit /quit");
});

/** An adopted --via-tmux grok: the surface shows the tmux client, the agent runs in pane %41 on ttys041. */
function adoptedTmux(): AdoptedSession {
    return { ...adoptedGrok(), tmuxSession: "work-grok", tmuxPane: "%41", tty: "ttys041" };
}

test("an adopted tmux session's exit goes to its own pane, never to the pane the session shows now", () => {
    expect(tmuxExitTarget(adoptedTmux())).toBe("%41");
    // A record written before panes were stored still names its session exactly.
    expect(tmuxExitTarget(created({ tmuxSession: "cmux-app-ab12cd" }))).toBe("=cmux-app-ab12cd:");
    expect(tmuxExitTarget(created())).toBeNull();
});

test("an adopted tmux pane that left its session, or now runs another terminal, gets no exit and no close", async () => {
    const cases: { label: string; listing: TmuxListing<TmuxPaneInfo> }[] = [
        { label: "pane gone", listing: { ok: true, items: [] } },
        {
            label: "pane id reused on another tty (tmux server restarted)",
            listing: {
                ok: true,
                items: [{ pane: "%41", session: "work-grok", tty: "/dev/ttys099", sessionCreatedMs: 0, visible: true }],
            },
        },
        { label: "tmux did not answer", listing: { ok: false, reason: "tmux list-panes did not answer within 10 s" } },
    ];

    for (const { label, listing } of cases) {
        for (const force of [false, true]) {
            // Lookup 1 is the first check; the pane changes before the exit (lookup 2).
            const changed = fake({
                adoptable: adoptedTmux(),
                tmuxPanes: (session, call) =>
                    call === 1
                        ? {
                              ok: true,
                              items: [
                                  { pane: "%41", session, tty: "/dev/ttys041", sessionCreatedMs: 0, visible: true },
                              ],
                          }
                        : listing,
                forbidIrreversible: true,
            });
            const report = await closeSession("0199ee55", { graceMs: 1_000, force, killTmux: true }, changed.io);

            expect({ label, force, outcome: report.outcome, exitSent: report.steps.exitSent }).toEqual({
                label,
                force,
                outcome: "refused",
                exitSent: false,
            });
            expect(changed.calls).toEqual(["adopt 0199ee55"]);
        }
    }
});

test("an adopted tmux session whose pane holds quits through that pane and closes its surface", async () => {
    const steady = fake({ adoptable: adoptedTmux(), runningChecks: 1 });
    const report = await closeSession("0199ee55", { graceMs: 1_000 }, steady.io);

    expect(report).toMatchObject({ outcome: "closed", reason: null, steps: { exitSent: true, workspaceClosed: true } });
    expect(steady.calls).toEqual(["adopt 0199ee55", "exit /exit", "close-surface S21"]);
});

test("a recorded tmux session whose pane left its session is refused before the exit; --force still closes", async () => {
    const lines = [created({ tmuxSession: "cmux-app-ab12cd", tmuxPane: "%41" })];
    const gone = fake({ lines, tmuxPanes: () => ({ ok: true, items: [] }), forbidIrreversible: true });

    expect((await closeSession("codex-app-ab12cd", { graceMs: 0 }, gone.io)).reason).toBe("workspace-moved");
    expect(gone.calls).toEqual([]);

    const holds = fake({ lines, runningChecks: 1 });
    expect((await closeSession("codex-app-ab12cd", { graceMs: 1_000 }, holds.io)).outcome).toBe("closed");
    expect(holds.calls).toEqual(["exit /quit", "close W9"]);
});

test("a tmux kill that fails leaves the close partial and the record open; one that works closes it", async () => {
    const lines = [created({ tmuxSession: "cmux-app-ab12cd" })];
    const failed = fake({
        lines,
        runningChecks: 1,
        killTmux: { ok: false, reason: "tmux kill-session did not answer" },
    });
    const report = await closeSession("codex-app-ab12cd", { graceMs: 1_000, killTmux: true }, failed.io);

    expect(report).toMatchObject({ outcome: "partial", steps: { tmuxKilled: false, workspaceClosed: true } });
    expect(report.notes.join(" ")).toContain("may still run");
    expect(openSessions(failed.lines)).toHaveLength(1);

    const killed = fake({ lines, runningChecks: 1 });
    const ok = await closeSession("codex-app-ab12cd", { graceMs: 1_000, killTmux: true }, killed.io);
    expect(ok).toMatchObject({ outcome: "closed", steps: { tmuxKilled: true } });
    expect(openSessions(killed.lines)).toEqual([]);
});

test("a known session whose transcript cannot be resolved, read, or gives no state is unreadable, not unknown", async () => {
    const lookup = (input: {
        transcriptOf?: (id: string) => Promise<{ filePath: string }>;
        stateOf?: () => { state: string; turnError: string | null } | null;
    }) =>
        readTurnLookup({
            sessionId: "s-1",
            agent: "codex",
            transcriptOf: input.transcriptOf ?? (async () => ({ filePath: "/t/s-1.jsonl" })),
            stateOf: input.stateOf ?? (() => ({ state: "AWAITING-INPUT", turnError: null })),
        });

    expect(
        await lookup({
            transcriptOf: async () => {
                throw new Error("no rollout for s-1");
            },
        })
    ).toMatchObject({ kind: "unreadable", sessionId: "s-1" });
    expect(await lookup({ stateOf: () => null })).toMatchObject({ kind: "unreadable", sessionId: "s-1" });
    expect(
        await lookup({
            stateOf: () => {
                throw new Error("EACCES");
            },
        })
    ).toMatchObject({ kind: "unreadable" });
    // The control: a readable transcript gives its state.
    expect(await lookup({})).toEqual({ kind: "read", sessionId: "s-1", state: "AWAITING-INPUT", error: null });
});

test("an unreadable known session gets no exit and no close without --force", async () => {
    const turn = { kind: "unreadable" as const, sessionId: "s-1", detail: "no transcript for s-1" };
    const refused = fake({ turn, forbidIrreversible: true });
    const report = await closeSession("codex-app-ab12cd", { graceMs: 0 }, refused.io);

    expect(report).toMatchObject({ outcome: "refused", reason: "turn-running", sessionId: "s-1" });
    expect(refused.calls).toEqual([]);

    // The control: a session whose turn ended still closes.
    const ended = fake({ runningChecks: 1 });
    expect((await closeSession("codex-app-ab12cd", { graceMs: 1_000 }, ended.io)).outcome).toBe("closed");
});

test("a close that waited for the name finds the session already closed, and never closes a newer one", async () => {
    const first = created();
    const reopened = created({ createdAt: "2026-10-08T18:00:00.000Z", workspace: "workspace:12" });
    // The old session was closed and a new one opened under the same name while this close waited.
    const lines: SessionRecordLine[] = [
        first,
        { type: "closed", name: first.name, createdAt: first.createdAt, closedAt: "x", outcome: "closed", steps: {} },
        reopened,
    ];
    const late = fake({ lines, forbidIrreversible: true });
    let reserved = "";
    late.io.store.reserve = async (name, fn) => {
        reserved = name;
        return fn();
    };
    // The slow close resolved the first session before it got the reservation (read 1); under the reservation
    // (read 2 on) the feed already holds the close and the newer session.
    let reads = 0;
    const realRead = late.io.store.read;
    late.io.store.read = () => {
        reads += 1;
        return reads === 1 ? [first] : realRead();
    };
    const stale = await closeSession("codex-app-ab12cd", { graceMs: 0 }, late.io);

    expect(reserved).toBe("codex-app-ab12cd");
    expect(stale.outcome).toBe("refused");
    expect(late.calls).toEqual([]);

    // A late closed line of the first session does not close the newer one.
    const afterLateClose: SessionRecordLine[] = [
        ...lines,
        { type: "closed", name: first.name, createdAt: first.createdAt, closedAt: "y", outcome: "closed", steps: {} },
    ];
    expect(openSessions(afterLateClose)).toEqual([reopened]);
    // A closed line written before generations were stored still closes what is open.
    expect(
        openSessions([...lines, { type: "closed", name: first.name, closedAt: "z", outcome: "closed", steps: {} }])
    ).toEqual([]);
});

test("a close of a name another agents command holds is refused as in use, and touches nothing", async () => {
    const busy = fake({ forbidIrreversible: true });
    busy.io.store.reserve = async (name) => {
        throw new SessionNameBusyError(name);
    };
    const report = await closeSession("codex-app-ab12cd", { graceMs: 0 }, busy.io);

    expect(report).toMatchObject({ outcome: "refused", reason: "in-use" });
    expect(busy.calls).toEqual([]);
});

test("a recorded tmux session's turn comes from its own pane and its own agent, never a second pane's or another agent's", () => {
    const start = Date.parse("2026-10-08T17:00:00.000Z");
    const record = created({ tmuxSession: "cmux-app-ab12cd", tmuxPane: "%41" });
    const refs = [
        journal({ sessionId: "codex-in-41", at: start + 1_000, tmuxPane: "%41", provider: "codex" }),
        // Newer: a grok the user started in the same pane after codex, and a codex in a second pane.
        journal({ sessionId: "grok-in-41", at: start + 5_000, tmuxPane: "%41", provider: "grok" }),
        journal({ sessionId: "codex-in-42", at: start + 9_000, tmuxPane: "%42", provider: "codex" }),
    ];

    // The live adapter passes only the recorded pane (%41).
    expect(recordedSessionIdOf({ record, refs, tmuxPanes: ["%41"] })).toBe("codex-in-41");
    // A legacy record without a pane: any pane of its session, still only its own agent.
    expect(
        recordedSessionIdOf({
            record: created({ tmuxSession: "cmux-app-ab12cd" }),
            refs,
            tmuxPanes: ["%41", "%42"],
        })
    ).toBe("codex-in-42");
});

test("--kill-tmux kills the recorded tmux session by id, never a newer session that took its name", async () => {
    const created_ms = 1_760_000_000_000;
    const lines = [created({ tmuxSession: "cmux-app-ab12cd", tmuxSessionCreatedMs: created_ms })];
    const listing = (sessionCreatedMs: number): TmuxListing<TmuxPaneInfo> => ({
        ok: true,
        items: [
            {
                pane: "%41",
                session: "cmux-app-ab12cd",
                tty: "/dev/ttys041",
                sessionCreatedMs,
                visible: true,
                sessionId: "$7",
            },
        ],
    });

    // Lookups 1 and 2 (before the check and the exit) see the recorded session; lookup 3, right before the kill,
    // sees a newer session that took the name.
    const replaced = fake({
        lines,
        runningChecks: 1,
        tmuxPanes: (_session, call) => listing(call <= 2 ? created_ms : created_ms + 5_000),
    });
    replaced.io.killTmux = async () => {
        throw new Error("tmux kill-session must not run on a replacement session");
    };
    const report = await closeSession("codex-app-ab12cd", { graceMs: 1_000, killTmux: true }, replaced.io);
    expect(report).toMatchObject({ outcome: "closed", steps: { tmuxKilled: false } });
    expect(report.notes.join(" ")).toContain("now a different session");

    // tmux does not answer before the kill: nothing is killed and the close stays partial.
    const unknown = fake({
        lines,
        runningChecks: 1,
        tmuxPanes: (_session, call) =>
            call <= 2 ? listing(created_ms) : { ok: false, reason: "tmux list-panes did not answer" },
    });
    unknown.io.killTmux = async () => {
        throw new Error("tmux kill-session must not run unchecked");
    };
    expect((await closeSession("codex-app-ab12cd", { graceMs: 1_000, killTmux: true }, unknown.io)).outcome).toBe(
        "partial"
    );

    // The control: the same session is killed, by its id.
    const same = fake({ lines, runningChecks: 1, tmuxPanes: () => listing(created_ms) });
    const ok = await closeSession("codex-app-ab12cd", { graceMs: 1_000, killTmux: true }, same.io);
    expect(ok).toMatchObject({ outcome: "closed", steps: { tmuxKilled: true } });
    expect(same.calls).toContain("kill $7");
});

test("a tmux session that came back under the same name and pane id gets no exit, even with --force", async () => {
    const createdMs = 1_760_000_000_000;
    const pane = (sessionCreatedMs: number): TmuxListing<TmuxPaneInfo> => ({
        ok: true,
        items: [{ pane: "%41", session: "work-grok", tty: "/dev/ttys041", sessionCreatedMs, visible: true }],
    });
    const adopted = { ...adoptedTmux(), tmuxSessionCreatedMs: createdMs };

    // The adopted session: never skipped, also with --force. The exit, close and kill fakes throw.
    for (const force of [false, true]) {
        const restarted = fake({
            adoptable: adopted,
            tmuxPanes: () => pane(createdMs + 60_000),
            forbidIrreversible: true,
        });
        const report = await closeSession("0199ee55", { graceMs: 1_000, force, killTmux: true }, restarted.io);

        expect({ force, outcome: report.outcome, exitSent: report.steps.exitSent }).toEqual({
            force,
            outcome: "refused",
            exitSent: false,
        });
        expect(report.notes.join(" ")).toContain("newer session");
        expect(restarted.calls).toEqual(["adopt 0199ee55"]);
    }

    // A recorded session is refused before the exit too, with and without --force: --force overrides a cmux ref
    // that may be right, never proof of another tmux session.
    const lines = [created({ tmuxSession: "work-grok", tmuxPane: "%41", tmuxSessionCreatedMs: createdMs })];

    for (const force of [false, true]) {
        const recorded = fake({ lines, tmuxPanes: () => pane(createdMs + 60_000), forbidIrreversible: true });
        const report = await closeSession("codex-app-ab12cd", { graceMs: 0, force, killTmux: true }, recorded.io);

        expect({ force, reason: report.reason, exitSent: report.steps.exitSent }).toEqual({
            force,
            reason: "workspace-moved",
            exitSent: false,
        });
        expect(recorded.calls).toEqual([]);
    }

    // The tmux server restarts during the turn check: the check right before the exit catches it, with --force.
    const lateRestart = fake({
        lines,
        tmuxPanes: (_session, call) => pane(call === 1 ? createdMs : createdMs + 60_000),
        forbidIrreversible: true,
    });
    const late = await closeSession("codex-app-ab12cd", { graceMs: 0, force: true }, lateRestart.io);
    expect({ reason: late.reason, exitSent: late.steps.exitSent }).toEqual({
        reason: "workspace-moved",
        exitSent: false,
    });
    expect(lateRestart.calls).toEqual([]);

    // The control for --force: the recorded generation still quits and closes, by its id.
    const forced = fake({ lines, tmuxPanes: () => pane(createdMs), runningChecks: 1 });
    const forcedReport = await closeSession("codex-app-ab12cd", { graceMs: 1_000, force: true }, forced.io);
    expect(forcedReport.outcome).toBe("closed");
    expect(forced.calls).toEqual(["exit /quit", "close W9 --force"]);

    // The control: the same generation still quits through its pane.
    const same = fake({ adoptable: adopted, tmuxPanes: () => pane(createdMs), runningChecks: 1 });
    expect((await closeSession("0199ee55", { graceMs: 1_000 }, same.io)).outcome).toBe("closed");
    expect(same.calls).toContain("exit /exit");
});

test("the caller's own workspace is never closed, whatever case its UUID is printed in", async () => {
    for (const caller of ["W9", "w9"]) {
        const own = fake({ caller, forbidIrreversible: true });
        const report = await closeSession("codex-app-ab12cd", { graceMs: 0, force: true }, own.io);

        expect({ caller, reason: report.reason }).toEqual({ caller, reason: "own-workspace" });
        expect(own.calls).toEqual([]);
    }

    // The control: another workspace's caller closes normally.
    const other = fake({ caller: "W-OTHER", runningChecks: 1 });
    expect((await closeSession("codex-app-ab12cd", { graceMs: 1_000 }, other.io)).outcome).toBe("closed");
});

function adoptedClaude(): AdoptedSession {
    return {
        ...adoptedGrok(),
        name: "0199cc33-0000-7000-8000-000000000003",
        agent: "claude",
        sessionId: "0199cc33-0000-7000-8000-000000000003",
    };
}

type Prompt = { text: string } | null;

/** A restart's edges over the close fake: each list is answered in order, and its last answer repeats. */
function restartFake(input: {
    running: boolean[];
    accounts: (string | null)[];
    questions?: (string | null)[];
    /** What the agent's own exit question lists, per check; null when it asks nothing. */
    exitQuestions?: (string[] | null)[];
    prompts?: Prompt[];
    items?: RunningItem[];
    shells?: (ShellAfterQuit | null)[];
    said?: ({ sent: true } | { sent: false; reason: string })[];
    /** Whether a shell owns the tab, per check; true when absent. */
    ready?: boolean[];
    /** The session the agent in the tab runs, per check; the subject's own when absent. */
    sessions?: (string | null)[];
    turn?: TurnLookup | null;
    subject?: AdoptedSession | null;
    forbidIrreversible?: boolean;
    tmuxPanes?: Parameters<typeof fake>[0]["tmuxPanes"];
    /** False for an agent whose prompt cannot be read at all (Codex, Grok). */
    keepsDraft?: boolean;
    /** The pid of the agent on the tty, per check; one unchanged process when absent. */
    pids?: (number | null)[];
}): { io: RestartIO; calls: string[] } {
    const subject = input.subject === undefined ? adoptedClaude() : input.subject;
    const base = fake({
        adoptable: subject,
        turn: input.turn,
        forbidIrreversible: input.forbidIrreversible,
        tmuxPanes: input.tmuxPanes,
    });
    const next = <T>(list: T[], fallback: T): (() => T) => {
        const left = [...list];
        let last = fallback;

        return () => {
            if (left.length > 0) {
                last = left.shift() as T;
            }

            return last;
        };
    };
    const running = next(input.running, false);
    const account = next(input.accounts, null);
    const question = next(input.questions ?? [], null);
    const exitQuestion = next<string[] | null>(input.exitQuestions ?? [], null);
    const prompt = next<Prompt>(input.prompts ?? [], { text: "" });
    const shell = next<ShellAfterQuit | null>(input.shells ?? [], { stays: true, shell: "-zsh" });
    const said = next<{ sent: true } | { sent: false; reason: string }>(input.said ?? [], { sent: true });
    const ready = next(input.ready ?? [], true);
    const session = next<string | null>(input.sessions ?? [], subject?.sessionId.toLowerCase() ?? null);
    const pid = next<number | null>(input.pids ?? [], 4001);
    const io: RestartIO = {
        ...base.io,
        agentPid: async () => pid(),
        agentRunning: async () => running(),
        accountNamed: async (_agent, requested) => {
            if (requested === "nobody") {
                throw new Error('no claude account matches "nobody" (known: work, side)');
            }

            return requested;
        },
        liveAccount: async () => account(),
        sessionTitle: async () => "fix login",
        readPrompt: async () => {
            const read = prompt();
            return read === null ? { kind: "unread", reason: "the screen shows no prompt" } : { kind: "read", ...read };
        },
        keepsDraft: () => input.keepsDraft ?? true,
        clearDraft: async () => {
            base.calls.push("clear-draft");
        },
        typeDraft: async (_subject, text) => {
            base.calls.push(`draft ${text}`);
        },
        runningItems: async () => input.items ?? [],
        shellAfterQuit: async () => shell(),
        launcherQuestion: async () => question(),
        exitQuestion: async () => {
            const items = exitQuestion();
            return items === null ? null : { accept: "enter", decline: "escape", items };
        },
        pressKey: async (_subject, key) => {
            base.calls.push(`key ${key}`);
        },
        shellReady: async () => ready(),
        runningSession: async () => session(),
        typeLine: async (_subject, line) => {
            base.calls.push(`type ${line}`);
        },
        notePlannedQuit: () => {
            base.calls.push("note");
            return () => base.calls.push("cancel-note");
        },
        say: async (_subject, text) => {
            base.calls.push(`say ${text}`);
            return said();
        },
    };

    return { io, calls: base.calls };
}

const NONE: ReadonlySet<RestartWarning> = new Set();
const RESTART = { graceMs: 2_000, resumeMs: 10_000, accept: NONE };
/** Running before the exit, gone after it, and running again once the resume command ran. */
const QUITS_AND_RESUMES = [true, false, false, false, true];
const RESUME_SIDE =
    "type cd -- '/repo/app' && 'tools' 'claude' 'start' 'side' '--' '--resume' '0199cc33-0000-7000-8000-000000000003'";
const acted = (calls: string[]) => calls.filter((call) => !call.startsWith("adopt"));

test("a plan says what a restart would do and cost, and changes nothing", async () => {
    const ready = restartFake({ running: [true], accounts: ["work"], forbidIrreversible: true });
    const { plan } = await inspectRestart({ query: "0199cc33", options: { account: "side" }, io: ready.io });

    expect(plan).toMatchObject({
        verdict: "ready",
        title: "fix login",
        fromAccount: "work",
        account: "side",
        warnings: [],
        draft: null,
        turnState: "AWAITING-INPUT",
    });
    expect(`type ${plan.command}`).toBe(RESUME_SIDE);
    expect(acted(ready.calls)).toEqual([]);

    const costly = restartFake({
        running: [true],
        accounts: ["work"],
        turn: { kind: "read", sessionId: "s-1", state: "RUNNING", error: null },
        prompts: [{ text: "  also check the links\n  and the relay " }],
        items: [{ pid: 77, command: "bun seek-monitor.ts", startedAt: 1_000 }],
        forbidIrreversible: true,
    });
    const found = (await inspectRestart({ query: "0199cc33", options: {}, io: costly.io })).plan;

    expect(found).toMatchObject({
        verdict: "needs-ok",
        account: "work",
        warnings: ["turn-unfinished", "prompt-drafted", "running-items"],
        draft: "  also check the links\n  and the relay",
        running: [{ pid: 77, command: "bun seek-monitor.ts" }],
    });
    expect(acted(costly.calls)).toEqual([]);

    // A turn the API refused (a usage limit) is over: nothing is lost, and the plan names the session for a "continue".
    const cut = restartFake({
        running: [true],
        accounts: ["work"],
        turn: { kind: "read", sessionId: "s-1", state: "AWAITING-INPUT", error: "rate_limit: the 5-hour limit" },
        forbidIrreversible: true,
    });
    const failed = (await inspectRestart({ query: "0199cc33", options: { account: "side" }, io: cut.io })).plan;

    expect(failed).toMatchObject({ verdict: "ready", warnings: [], turnError: "rate_limit: the 5-hour limit" });
    expect(failed.notes.join(" ")).toContain("ended with an error (rate_limit: the 5-hour limit)");
});

test("a plan refuses what cannot be restarted: an unknown account, no account at all, no session", async () => {
    const cases: { label: string; fake: Parameters<typeof restartFake>[0]; account?: string; reason: RestartReason }[] =
        [
            {
                label: "unknown account",
                fake: { running: [true], accounts: ["work"] },
                account: "nobody",
                reason: "no-account",
            },
            {
                label: "keychain login, no --account",
                fake: { running: [true], accounts: [null] },
                reason: "no-account",
            },
            {
                label: "no session",
                fake: { running: [true], accounts: ["work"], subject: null },
                account: "side",
                reason: "not-found",
            },
        ];

    for (const entry of cases) {
        const { io, calls } = restartFake({ ...entry.fake, forbidIrreversible: true });
        const report = await restartSession({
            query: "0199cc33",
            options: { ...RESTART, account: entry.account },
            io: io,
        });

        expect({ label: entry.label, outcome: report.outcome, reason: report.reason }).toEqual({
            label: entry.label,
            outcome: "refused",
            reason: entry.reason,
        });
        expect(acted(calls)).toEqual([]);
    }
});

test("a restart quits the agent, types the harness's resume command for the account into the same tab, and checks the account", async () => {
    const { io, calls } = restartFake({ running: QUITS_AND_RESUMES, accounts: ["work", "side"] });
    const report = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: io });

    expect(report).toMatchObject({
        outcome: "restarted",
        reason: null,
        fromAccount: "work",
        account: "side",
        steps: { exitSent: true, agentExited: true, questionDeclined: false, resumeTyped: true, resumed: true },
    });
    expect(acted(calls)).toEqual(["note", "exit /exit", RESUME_SIDE]);
    expect(calls).not.toContain("close-surface S21");
});

test("a session inside tmux restarts like one in a tab: a ready plan, then the quit, the resume and the account check", async () => {
    const subject: AdoptedSession = { ...adoptedClaude(), tmuxSession: "work-claude", tmuxPane: "%41", tty: "ttys041" };
    const planned = restartFake({ running: [true], accounts: ["work"], subject, forbidIrreversible: true });

    expect(
        (await inspectRestart({ query: "0199cc33", options: { account: "side" }, io: planned.io })).plan
    ).toMatchObject({
        verdict: "ready",
        reason: null,
        fromAccount: "work",
        account: "side",
    });
    expect(acted(planned.calls)).toEqual([]);

    const { io, calls } = restartFake({ running: QUITS_AND_RESUMES, accounts: ["work", "side"], subject });
    const report = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: io });

    expect(report).toMatchObject({
        outcome: "restarted",
        reason: null,
        steps: { exitSent: true, agentExited: true, resumeTyped: true, resumed: true },
    });
    expect(acted(calls)).toEqual(["note", "exit /exit", RESUME_SIDE]);

    // Its pane left the tmux session since the plan: the quit is refused before the exit, so nothing waits for a resume.
    const moved = restartFake({
        running: [true],
        accounts: ["work"],
        subject,
        tmuxPanes: () => ({ ok: true, items: [] }),
        forbidIrreversible: true,
    });
    const refused = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: moved.io });

    expect({ outcome: refused.outcome, reason: refused.reason }).toEqual({
        outcome: "refused",
        reason: "workspace-moved",
    });
    // No exit went out, so the planned-quit note is taken back: a quit the person makes later is their own.
    expect(acted(moved.calls)).toEqual(["note", "cancel-note"]);
});

test("an agent that is its terminal's own command is refused before anything quits, with the resume command to run by hand", async () => {
    const subject: AdoptedSession = { ...adoptedClaude(), tmuxSession: "work-claude", tmuxPane: "%41", tty: "ttys041" };
    // `tmux new 'tools claude run work'`: the pane closes when Claude quits, so no shell would take the resume command.
    const closes: ShellAfterQuit = { stays: false, root: "/bin/zsh -c tools claude run work" };
    const planned = restartFake({
        running: [true],
        accounts: ["work"],
        subject,
        shells: [closes],
        forbidIrreversible: true,
    });
    const { plan } = await inspectRestart({ query: "0199cc33", options: { account: "side" }, io: planned.io });

    expect(plan).toMatchObject({ verdict: "refused", reason: "no-shell" });
    expect(`type ${plan.command}`).toBe(RESUME_SIDE);
    expect(plan.notes.join(" ")).toContain("no shell stays in tmux pane %41 after the claude quits");
    expect(plan.notes.join(" ")).toContain(`then run this in a shell: ${plan.command}`);
    expect(acted(planned.calls)).toEqual([]);

    const { io, calls } = restartFake({
        running: QUITS_AND_RESUMES,
        accounts: ["work", "side"],
        subject,
        shells: [closes],
        forbidIrreversible: true,
    });
    const report = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: io });

    expect({ outcome: report.outcome, reason: report.reason, exitSent: report.steps.exitSent }).toEqual({
        outcome: "refused",
        reason: "no-shell",
        exitSent: false,
    });
    expect(acted(calls)).toEqual([]);

    // Processes that cannot be read do not refuse: the plan says so and stays ready.
    const unread = restartFake({ running: [true], accounts: ["work"], shells: [null], forbidIrreversible: true });
    const open = (await inspectRestart({ query: "0199cc33", options: { account: "side" }, io: unread.io })).plan;

    expect(open.verdict).toBe("ready");
    expect(open.notes.join(" ")).toContain(
        "whether a shell stays in surface:21 after the claude quits could not be read"
    );
});

const CLAUDE_LINE = "/Users/alice/.bun/bin/claude --resume 0199cc33-0000-7000-8000-000000000003";
/** `tools claude run` starts Claude through its launcher (bun) and `zsh -ic 'exec …'`: both end with Claude. */
const LAUNCHED = [
    CLAUDE_LINE,
    "/bin/zsh -ic exec ccc '--resume' '0199cc33-0000-7000-8000-000000000003'",
    "bun run /Users/alice/GenesisTools/src/claude/index.ts run work --",
];
const LOGIN = "/usr/bin/login -flp alice /bin/bash --noprofile --norc -c exec -l /bin/zsh";
const CMUX_APP = "/Applications/cmux.app/Contents/MacOS/cmux";

/** An agent's ancestry as `ancestry` reads it, the agent first: user 501's processes on `tty`, unless an entry says otherwise. */
function ancestryOf(tty: string, entries: (string | Partial<ProcessEntry>)[]): ProcessEntry[] {
    return entries.map((entry, index) => {
        const given = typeof entry === "string" ? { command: entry } : entry;
        const command = given.command ?? null;

        return {
            pid: 900 - index,
            ppid: 899 - index,
            pgid: null,
            uid: 501,
            name: command === null ? "" : programName(command),
            command,
            tty,
            startMs: null,
            zombie: false,
            state: "S",
            ...given,
        };
    });
}

test("a shell stays after the agent quits only when one waits at its prompt above the agent on its terminal; its name alone answers wrong", () => {
    const cases: { label: string; chain: ProcessEntry[]; expected: ShellAfterQuit | null }[] = [
        {
            label: "a cmux tab where the person typed tools claude run",
            chain: ancestryOf("ttys015", [
                ...LAUNCHED,
                "-/bin/zsh",
                { command: LOGIN, uid: 0 },
                { command: CMUX_APP, tty: null },
            ]),
            expected: { stays: true, shell: "-/bin/zsh" },
        },
        {
            label: "a tmux pane with no command of its own: its login shell",
            chain: ancestryOf("ttys041", [...LAUNCHED, "/bin/zsh", { command: "tmux new-session -d", tty: null }]),
            expected: { stays: true, shell: "/bin/zsh" },
        },
        {
            label: "tmux new 'tools claude run work': the pane runs its command through zsh -c",
            chain: ancestryOf("ttys041", [
                ...LAUNCHED,
                "/bin/zsh -c tools claude run work",
                { command: "tmux new-session -d tools claude run work", tty: null },
            ]),
            expected: { stays: false, root: "/bin/zsh -c tools claude run work" },
        },
        {
            label: "a wrapper script under bash as the pane's own command",
            chain: ancestryOf("ttys041", [
                CLAUDE_LINE,
                "bash /Users/alice/bin/tools claude run work",
                { command: "tmux new-session -d", tty: null },
            ]),
            expected: { stays: false, root: "bash /Users/alice/bin/tools claude run work" },
        },
        {
            label: "a pane GenesisTools starts for a command line: the login shell with -lic",
            chain: ancestryOf("ttys041", [
                CLAUDE_LINE,
                "/bin/zsh -lic claude --resume 0199cc33-0000-7000-8000-000000000003",
                { command: "tmux new-session -d", tty: null },
            ]),
            expected: { stays: false, root: "/bin/zsh -lic claude --resume 0199cc33-0000-7000-8000-000000000003" },
        },
        {
            label: "exec claude in a tab: only root's login is above it",
            chain: ancestryOf("ttys015", [CLAUDE_LINE, { command: LOGIN, uid: 0 }, { command: CMUX_APP, tty: null }]),
            expected: { stays: false, root: CLAUDE_LINE },
        },
        {
            label: "the chain ends on the terminal (a parent went away)",
            chain: ancestryOf("ttys041", LAUNCHED),
            expected: null,
        },
        {
            label: "a shell above the agent with no readable command line",
            chain: ancestryOf("ttys041", [CLAUDE_LINE, { command: null, name: "zsh" }, { command: "tmux", tty: null }]),
            expected: null,
        },
        {
            label: "an agent with no terminal",
            chain: ancestryOf("ttys041", [{ command: CLAUDE_LINE, tty: null }]),
            expected: null,
        },
    ];

    for (const entry of cases) {
        expect({ label: entry.label, shell: shellLeftAfterQuit(entry.chain) }).toEqual({
            label: entry.label,
            shell: entry.expected,
        });
    }

    // The control: by name the launcher's `zsh -ic` and the bash wrapper are shells, which is why a name test cannot tell.
    expect(isShellProgram(LAUNCHED[1])).toBe(true);
    expect(isShellProgram("bash /Users/alice/bin/tools claude run work")).toBe(true);
});

test("a warning nobody accepted refuses the restart before anything is sent, also one that showed up since the plan", async () => {
    const warned: Parameters<typeof restartFake>[0][] = [
        { running: [true], accounts: ["work"], prompts: [{ text: "half a thought" }] },
        { running: [true], accounts: ["work"], items: [{ pid: 9, command: "bun watch.ts", startedAt: null }] },
        {
            running: [true],
            accounts: ["work"],
            turn: { kind: "read", sessionId: "s-1", state: "STALLED", error: null },
        },
    ];

    for (const input of warned) {
        const { io, calls } = restartFake({ ...input, forbidIrreversible: true });
        const report = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: io });

        expect(report).toMatchObject({ outcome: "refused", reason: "not-accepted" });
        expect(acted(calls)).toEqual([]);
    }
});

test("an accepted draft is taken out before the quit and typed back, not sent, after the resume", async () => {
    const { io, calls } = restartFake({
        running: QUITS_AND_RESUMES,
        accounts: ["work", "side"],
        // What the plan reads, then the empty prompt after the clear keys, then the resumed session's prompt.
        prompts: [{ text: "also check the links" }, { text: "" }],
    });
    const report = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, account: "side", accept: new Set<RestartWarning>(["prompt-drafted"]) },
        io: io,
    });

    expect(report).toMatchObject({
        outcome: "restarted",
        draft: "also check the links",
        steps: { draftCleared: true, resumed: true, draftRestored: true },
    });
    expect(acted(calls)).toEqual(["clear-draft", "note", "exit /exit", RESUME_SIDE, "draft also check the links"]);
});

test("a text that stays in the prompt after the clear keys is a suggestion: nothing is typed back", async () => {
    const { io, calls } = restartFake({
        running: QUITS_AND_RESUMES,
        accounts: ["work", "side"],
        prompts: [{ text: "continue" }],
    });
    const report = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, account: "side", accept: new Set<RestartWarning>(["prompt-drafted"]) },
        io: io,
    });

    expect(report).toMatchObject({
        outcome: "restarted",
        draft: null,
        steps: { draftCleared: false, draftRestored: false },
    });
    expect(calls.some((call) => call.startsWith("draft"))).toBe(false);
});

test("an accepted unfinished turn is quit, and the message goes out once the session takes it", async () => {
    const { io, calls } = restartFake({
        running: QUITS_AND_RESUMES,
        accounts: ["work"],
        turn: { kind: "read", sessionId: "s-1", state: "RUNNING", error: null },
        said: [{ sent: false, reason: "session 0199cc33 has no live cmux surface" }, { sent: true }],
    });
    const report = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, message: "continue", accept: new Set<RestartWarning>(["turn-unfinished"]) },
        io: io,
    });

    expect(report).toMatchObject({
        outcome: "restarted",
        account: "work",
        steps: { resumed: true, messageSent: true },
    });
    expect(calls.filter((call) => call.startsWith("say"))).toEqual(["say continue", "say continue"]);
    expect(report.command).toContain("'start' 'work' '--' '--resume'");
});

test("a message whose submit key was lost gets Enter until it leaves the prompt; a text of the person gets no key", async () => {
    const after = async (prompts: Prompt[]) => {
        const { io, calls } = restartFake({
            running: QUITS_AND_RESUMES,
            accounts: ["work"],
            // The plan reads the prompt once; then it is not drawn, and drawn for two reads, before the message goes out.
            prompts: [{ text: "" }, null, { text: "" }, { text: "" }, ...prompts],
        });
        const message = "continue. first of all, resume the subagents";
        const report = await restartSession({ query: "0199cc33", options: { ...RESTART, message }, io });
        return { report, sent: calls.filter((call) => /^(say|key)/.test(call)) };
    };
    const held = { text: "continue. first of all, resume\nthe subagents" };
    const say = "say continue. first of all, resume the subagents";

    const lost = await after([held, held, { text: "" }]);
    expect(lost.sent).toEqual([say, "key enter", "key enter"]);
    expect(lost.report).toMatchObject({ outcome: "restarted", steps: { messageSent: true } });

    const typing = await after([{ text: "cont" }]);
    expect(typing.sent).toEqual([say]);
    expect(typing.report.steps.messageSent).toBe(true);

    const stuck = await after([held]);
    expect(stuck.report).toMatchObject({ outcome: "partial", steps: { resumed: true, messageSent: false } });
    expect(stuck.report.notes.join(" ")).toContain("still stands in its prompt, not sent");

    const blind = restartFake({ running: QUITS_AND_RESUMES, accounts: ["work"], prompts: [{ text: "" }, null] });
    const unseen = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, message: "continue" },
        io: blind.io,
    });
    expect(unseen).toMatchObject({ outcome: "partial", steps: { resumed: true, messageSent: false } });
    expect(blind.calls).not.toContain("say continue");
});

test("an agent that asks before it stops its background work: accepted, it exits; not accepted, it stays", async () => {
    const items = ["shell · bun wait.ts", "subagent · fix the lane"];
    const running = [true, true, true, false, false, false, true];
    const asks = restartFake({ running, accounts: ["work", "side"], exitQuestions: [items, null] });
    const ended = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, account: "side", accept: new Set<RestartWarning>(["running-items"]) },
        io: asks.io,
    });

    expect(ended).toMatchObject({ outcome: "restarted", steps: { agentExited: true, resumed: true } });
    expect(asks.calls.indexOf("key enter")).toBeGreaterThan(asks.calls.indexOf("exit /exit"));
    expect(asks.calls.indexOf(RESUME_SIDE)).toBeGreaterThan(asks.calls.indexOf("key enter"));
    expect(ended.notes).toContain(`its background work ended with the restart: ${items.join("; ")}`);

    const stays = restartFake({ running: [true], accounts: ["work"], exitQuestions: [items, null] });
    const kept = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: stays.io });

    expect(kept).toMatchObject({ outcome: "refused", reason: "not-accepted", steps: { resumeTyped: false } });
    expect(acted(stays.calls)).toEqual(["note", "exit /exit", "key escape", "cancel-note"]);
    expect(kept.notes.join(" ")).toContain("subagent · fix the lane");
});

test("Claude's exit question is read off the screen with what it would stop, and only while Enter would exit", () => {
    const question = claudeLaunch.exitQuestion;
    const screen = (cursor: number) =>
        [
            "✻ Waiting for 1 background agent to finish",
            "▔▔▔▔▔▔▔▔▔▔",
            "  Background work is running",
            "  The following will stop when you exit:",
            "",
            "  shell · bun '/work/scripts/wait.ts' --max 200",
            "  subagent · (S) Fix the Swift lane",
            "",
            ...["Exit and stop tasks", "Move to background and exit", "Stay"].map(
                (option, i) => `  ${cursor === i + 1 ? "❯" : " "} ${i + 1}. ${option}`
            ),
            "",
            "  enter to confirm · esc to cancel",
        ].join("\n");

    expect(question?.shows.test(screen(1))).toBe(true);
    expect(question?.shows.test(screen(3))).toBe(false);
    expect(question?.items(screen(1))).toEqual([
        "shell · bun '/work/scripts/wait.ts' --max 200",
        "subagent · (S) Fix the Swift lane",
    ]);
});
test("a launcher that still holds the tab with its question gets the decline key before anything is typed", async () => {
    // The launcher outlives the agent (running stays true through the grace), asks once, then ends.
    const { io, calls } = restartFake({
        running: [true, true, true, true, true, true, true, false, false, true],
        accounts: ["work", "side"],
        questions: ["escape", null],
    });
    const report = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, graceMs: 1_000, account: "side" },
        io: io,
    });

    expect(report).toMatchObject({ outcome: "restarted", steps: { questionDeclined: true, resumed: true } });
    expect(calls.indexOf("key escape")).toBeGreaterThan(calls.indexOf("exit /exit"));
    expect(calls.indexOf(RESUME_SIDE)).toBeGreaterThan(calls.indexOf("key escape"));
    expect(report.notes).toEqual([]);
});

test("a tab that never returns to its shell gets no resume command; a wrong account after the resume is partial", async () => {
    const busy = restartFake({ running: [true], accounts: ["work"] });
    const stuck = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: busy.io });

    expect(stuck).toMatchObject({
        outcome: "partial",
        reason: "tab-busy",
        steps: { exitSent: true, resumeTyped: false },
    });
    expect(busy.calls.some((call) => call.startsWith("type"))).toBe(false);
    expect(stuck.notes.join(" ")).toContain("'start' 'side'");

    const wrong = restartFake({ running: QUITS_AND_RESUMES, accounts: ["work", "work"] });
    const report = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: wrong.io });

    expect(report).toMatchObject({
        outcome: "partial",
        reason: "not-resumed",
        steps: { resumeTyped: true, resumed: false },
    });
});

test("a draft cmux finds itself refuses the restart with cmux's own word, and a failed quit says how to resume", async () => {
    const draft = restartFake({ running: [true], accounts: ["work"] });
    draft.io.sendExit = async () => {
        throw new Error(
            "cmux paste failed (1): the agent prompt in surface:21 holds text someone is typing, so nothing was sent"
        );
    };
    const refused = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: draft.io });

    expect(refused).toMatchObject({ outcome: "refused", reason: "draft-present", steps: { resumeTyped: false } });

    const broken = restartFake({ running: [true], accounts: ["work"] });
    broken.io.sendExit = async () => {
        throw new Error("cmux paste timed out");
    };
    const failed = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: broken.io });

    expect(failed).toMatchObject({ outcome: "partial", reason: "quit-failed" });
    expect(failed.notes.join(" ")).toContain("'start' 'side' '--' '--resume'");
    expect(broken.calls.some((call) => call.startsWith("type"))).toBe(false);
});

test("--confirm restarts the ready sessions, and one with a warning only when it is named or forced", () => {
    const plan = (id: string, verdict: RestartPlan["verdict"], title: string): RestartPlan => ({
        query: id,
        session: id,
        title,
        agent: "claude",
        sessionId: id,
        surface: `surface:${id.slice(-1)}`,
        fromAccount: "work",
        account: "side",
        command: "cd",
        turnState: null,
        turnError: null,
        draft: null,
        running: [],
        warnings: verdict === "needs-ok" ? ["prompt-drafted"] : [],
        verdict,
        reason: verdict === "refused" ? "no-account" : null,
        notes: [],
    });
    const plans = [
        plan("0199aaaa-1", "ready", "fix login"),
        plan("0199bbbb-2", "needs-ok", "Power"),
        plan("0199cccc-3", "refused", "old"),
    ];
    const ids = (list: RestartPlan[]) => list.map((entry) => entry.sessionId);

    const plain = confirmedPlans(plans, { named: () => false });
    expect(ids(plain.chosen)).toEqual(["0199aaaa-1"]);
    expect(ids(plain.held)).toEqual(["0199bbbb-2"]);
    expect(ids(confirmedPlans(plans, { named: (entry) => namesSession("0199bbbb", entry) }).chosen)).toHaveLength(2);
    expect(ids(confirmedPlans(plans, { force: true, named: () => false }).chosen)).toHaveLength(2);

    expect(namesSession("power", plans[1])).toBe(true);
    expect(namesSession("surface:2", plans[1])).toBe(true);
    expect(namesSession("0199", plans[1])).toBe(true);
    expect(namesSession("pow", plans[1])).toBe(false);
    expect(namesSession("", plans[1])).toBe(false);
});

test("Claude's prompt is read off the screen: empty, one line, several lines, and none while a dialog shows", () => {
    const rule = "─".repeat(40);
    const status = "  claude-fable-5-2 app HEAD\n  ⏵⏵ bypass permissions on";

    expect(claudePromptOf(`reply\n${rule}\n❯ \n${rule}\n${status}`)).toEqual({ text: "" });
    expect(claudePromptOf(`reply\n${rule} fix login ─\n❯ genesist\n${rule}\n${status}`)).toEqual({ text: "genesist" });
    expect(claudePromptOf(`${rule}\n❯ also the links\n  and the relay\n${rule}\n${status}`)).toEqual({
        text: "also the links\nand the relay",
    });
    // An indented draft keeps its indent: it is typed back as it stood.
    expect(claudePromptOf(`${rule}\n❯   return 1\n${rule}\n${status}`)).toEqual({ text: "  return 1" });
    expect(claudePromptOf(` Do you trust this folder?\n ❯ No, exit\n   Yes\n Enter to confirm`)).toBeNull();
    expect(claudePromptOf("➜  app git:(main) ✗ ")).toBeNull();
});

test("a planned quit note is taken once, within its time", () => {
    const id = `0199dd44-0000-7000-8000-${String(Date.now()).padStart(12, "0")}`;

    expect(takePlannedQuit("claude", id, 1_000)).toBe(false);
    notePlannedQuit("claude", id, 1_000);
    expect(takePlannedQuit("codex", id, 2_000)).toBe(false);
    expect(takePlannedQuit("claude", id, 2_000)).toBe(true);
    expect(takePlannedQuit("claude", id, 2_500)).toBe(false);
    notePlannedQuit("claude", id, 10_000);
    expect(takePlannedQuit("claude", id, 10_000 + PLANNED_QUIT_TTL_MS)).toBe(false);

    // A restart whose exit never went out takes its own note back, and never a newer one.
    cancelPlannedQuit("claude", id, notePlannedQuit("claude", id, 20_000));
    expect(takePlannedQuit("claude", id, 20_500)).toBe(false);
    const older = notePlannedQuit("claude", id, 30_000);
    notePlannedQuit("claude", id, 30_100);
    cancelPlannedQuit("claude", id, older);
    expect(takePlannedQuit("claude", id, 30_200)).toBe(true);
});

/** The tmux and cmux ends of a session's terminal, each call written down; the agent's pane is %41 on ttys041. */
function terminalFake(
    panes: TmuxPaneInfo[] = [
        { pane: "%41", session: "work-grok", tty: "/dev/ttys041", sessionCreatedMs: 0, visible: true },
    ]
) {
    const calls: string[] = [];
    const deps: SessionTerminalDeps = {
        runCmux: async (args) => {
            calls.push(`cmux ${args.join(" ")}`);
            return { code: 0, stdout: "cmux screen", stderr: "" };
        },
        tmuxPanes: async () => ({ ok: true, items: panes }),
        tmuxCapture: async (target, lines) => {
            calls.push(`capture ${target} ${lines}`);
            return { ok: true, text: "pane screen" };
        },
        tmuxSend: async (target, keys) => {
            calls.push(`tmux ${target} ${keys.join(" ")}`);
            return { ok: true };
        },
        sleep: async (ms) => {
            calls.push(`sleep ${ms}`);
        },
    };

    return { deps, calls };
}

test("a session inside tmux is read and typed into through its own pane, never through the tab that shows tmux", async () => {
    const tmux = terminalFake();
    const pane = sessionTerminal(adoptedTmux(), tmux.deps);

    expect(await pane.read(80)).toBe("pane screen");
    await pane.write({ keys: [{ text: "cd -- '/repo/app' && tools grok start side" }, "enter"] });
    await pane.write({ keys: ["ctrl+c", "escape"] });
    expect(tmux.calls).toEqual([
        "capture %41 80",
        "tmux %41 -l -- cd -- '/repo/app' && tools grok start side",
        "sleep 300",
        "tmux %41 Enter",
        "tmux %41 C-c",
        "tmux %41 Escape",
    ]);

    // The same session outside tmux is read and typed into through its cmux surface, by UUID.
    const tab = terminalFake();
    const surface = sessionTerminal(adoptedGrok(), tab.deps);

    expect(await surface.read(30)).toBe("cmux screen");
    await surface.write({ keys: ["ctrl+c"] });
    expect(tab.calls).toEqual(["cmux read-screen --surface S21 --lines 30", "cmux send-key --surface S21 ctrl+c"]);
});

test("a tmux pane that left its session or now runs another terminal is neither read nor typed into", async () => {
    const elsewhere: TmuxPaneInfo = {
        pane: "%41",
        session: "work-grok",
        tty: "/dev/ttys099",
        sessionCreatedMs: 0,
        visible: true,
    };

    for (const panes of [[], [elsewhere]]) {
        const moved = terminalFake(panes);
        const pane = sessionTerminal(adoptedTmux(), moved.deps);

        expect(await pane.read(80)).toBeNull();
        await expect(pane.write({ keys: [{ text: "cd -- '/repo/app'" }, "enter"] })).rejects.toThrow(
            "nothing is typed into it"
        );
        expect(moved.calls).toEqual([]);
    }

    // A key tmux has no name for stops the write before anything is typed.
    const odd = terminalFake();

    await expect(sessionTerminal(adoptedTmux(), odd.deps).write({ keys: [{ text: "half" }, "f13"] })).rejects.toThrow(
        'the key "f13" has no tmux name'
    );
    expect(odd.calls).toEqual([]);
    expect(["enter", "escape", "ctrl+c", "ctrl-u", "tab"].map(tmuxKeyName)).toEqual([
        "Enter",
        "Escape",
        "C-c",
        "C-u",
        "Tab",
    ]);
});

test("an accepted unfinished turn still gets every identity check; only --force skips a recorded one", async () => {
    const lines = [created({ tmuxSession: "cmux-app-ab12cd", tmuxPane: "%41" })];
    const turn: TurnLookup = { kind: "read", sessionId: "s-1", state: "RUNNING", error: null };
    const gone = fake({ lines, turn, tmuxPanes: () => ({ ok: true, items: [] }), forbidIrreversible: true });

    expect((await closeSession("codex-app-ab12cd", { graceMs: 0, allowUnfinishedTurn: true }, gone.io)).reason).toBe(
        "workspace-moved"
    );
    expect(gone.calls).toEqual([]);

    const running = fake({ lines, turn, forbidIrreversible: true });
    expect((await closeSession("codex-app-ab12cd", { graceMs: 0 }, running.io)).reason).toBe("turn-running");

    const holds = fake({ lines, turn, runningChecks: 1 });
    expect(
        (await closeSession("codex-app-ab12cd", { graceMs: 1_000, allowUnfinishedTurn: true }, holds.io)).outcome
    ).toBe("closed");
});

test("an unread prompt is no empty prompt: it refuses where a draft could be lost, and a failed read after the clear keys quits nothing", async () => {
    const accepted = new Set<RestartWarning>(["prompt-unread", "prompt-drafted"]);
    const refused = restartFake({ running: [true], accounts: ["work"], prompts: [null], forbidIrreversible: true });
    expect(
        await restartSession({
            query: "0199cc33",
            options: { ...RESTART, account: "side", accept: accepted },
            io: refused.io,
        })
    ).toMatchObject({ outcome: "refused", reason: "prompt-unread", steps: { exitSent: false } });
    expect(acted(refused.calls)).toEqual([]);

    // A prompt no agent of this kind can show: tmux has no draft guard, so it refuses; a cmux tab has one.
    const tmuxSubject: AdoptedSession = { ...adoptedClaude(), tmuxSession: "work-claude", tmuxPane: "%41" };
    const tmux = restartFake({
        running: [true],
        accounts: ["work"],
        prompts: [null],
        keepsDraft: false,
        subject: tmuxSubject,
        forbidIrreversible: true,
    });
    expect((await inspectRestart({ query: "0199cc33", options: { account: "side" }, io: tmux.io })).plan).toMatchObject(
        { verdict: "refused", reason: "prompt-unread" }
    );

    const tab = restartFake({ running: [true], accounts: ["work"], prompts: [null], keepsDraft: false });
    expect((await inspectRestart({ query: "0199cc33", options: { account: "side" }, io: tab.io })).plan).toMatchObject({
        verdict: "needs-ok",
        warnings: ["prompt-unread"],
    });

    // The draft was read and the clear keys went out, then the prompt could not be read: nothing quits.
    const lost = restartFake({ running: [true], accounts: ["work"], prompts: [{ text: "half a thought" }, null] });
    const stopped = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, account: "side", accept: new Set<RestartWarning>(["prompt-drafted"]) },
        io: lost.io,
    });

    expect(stopped).toMatchObject({ outcome: "refused", reason: "prompt-unread", steps: { exitSent: false } });
    expect(stopped.notes.join(" ")).toContain("it was: half a thought");
    expect(acted(lost.calls)).toEqual(["clear-draft"]);

    // Other text than the draft after the clear keys cannot be told from a suggestion: nothing quits either.
    const other = restartFake({
        running: [true],
        accounts: ["work"],
        prompts: [{ text: "half a thought" }, { text: "half" }],
    });
    const kept = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, account: "side", accept: new Set<RestartWarning>(["prompt-drafted"]) },
        io: other.io,
    });

    expect(kept).toMatchObject({ outcome: "refused", reason: "prompt-unread" });
    expect(acted(other.calls)).toEqual(["clear-draft"]);
});

test("the draft goes back only into an empty prompt, and every end that does not type it back carries its text", async () => {
    const accept = new Set<RestartWarning>(["prompt-drafted"]);
    // The resumed session's prompt never reads: nothing is typed, and the report holds the draft.
    const unread = restartFake({
        running: QUITS_AND_RESUMES,
        accounts: ["work", "side"],
        prompts: [{ text: "also check the links" }, { text: "" }, null],
    });
    const partial = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, account: "side", accept },
        io: unread.io,
    });

    expect(partial).toMatchObject({ outcome: "partial", steps: { resumed: true, draftRestored: false } });
    expect(partial.notes.join(" ")).toContain("was not typed back; it was: also check the links");
    expect(unread.calls.some((call) => call.startsWith("draft "))).toBe(false);

    // The session never runs again: the report names the draft as well.
    const gone = restartFake({
        running: [true, false],
        accounts: ["work"],
        prompts: [{ text: "also check the links" }, { text: "" }],
    });
    const lost = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, account: "side", accept },
        io: gone.io,
    });

    expect(lost).toMatchObject({ outcome: "partial", reason: "not-resumed" });
    expect(lost.notes.join(" ")).toContain("it was: also check the links");
});

test("clear keys that fail to send refuse the restart and report the draft", async () => {
    const fail = restartFake({ running: [true], accounts: ["work"], prompts: [{ text: "half a thought" }] });
    fail.io.clearDraft = async () => {
        throw new Error("the tmux pane moved");
    };
    const report = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, account: "side", accept: new Set<RestartWarning>(["prompt-drafted"]) },
        io: fail.io,
    });

    expect(report).toMatchObject({ outcome: "refused", reason: "prompt-unread", steps: { exitSent: false } });
    expect(report.notes.join(" ")).toContain("the tmux pane moved");
    expect(report.notes.join(" ")).toContain("it was: half a thought");
    expect(acted(fail.calls)).toEqual([]);
});

test("after a refused quit the draft is not typed into a tab that now runs another session", async () => {
    const other = restartFake({
        running: [true],
        accounts: ["work"],
        prompts: [{ text: "also check the links" }, { text: "" }],
        sessions: ["0199dd44-0000-7000-8000-000000000009"],
        pids: [4001, 5002],
    });
    other.io.sendExit = async () => {
        throw new Error("cmux paste failed (1): the agent prompt holds text someone is typing, so nothing was sent");
    };
    const report = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, account: "side", accept: new Set<RestartWarning>(["prompt-drafted"]) },
        io: other.io,
    });

    expect(report).toMatchObject({ outcome: "refused", steps: { draftRestored: false } });
    expect(report.notes.join(" ")).toContain("it was: also check the links");
    expect(other.calls.some((call) => call.startsWith("draft "))).toBe(false);
});

test("the resume command waits for a shell, and only the restarted session counts as resumed", async () => {
    // The agent quit, but the launcher still owns the terminal: nothing is typed.
    const held = restartFake({ running: [true, false], accounts: ["work"], ready: [false] });
    const busy = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: held.io });

    expect(busy).toMatchObject({ outcome: "partial", reason: "tab-busy" });
    expect(held.calls.some((call) => call.startsWith("type "))).toBe(false);

    // Another session on the same account starts in the tab: it is not the restarted one.
    const other = restartFake({
        running: QUITS_AND_RESUMES,
        accounts: ["work", "side"],
        sessions: ["0199dd44-0000-7000-8000-000000000009"],
    });
    const wrong = await restartSession({ query: "0199cc33", options: { ...RESTART, account: "side" }, io: other.io });

    expect(wrong).toMatchObject({ outcome: "partial", reason: "not-resumed", steps: { resumed: false } });
    expect(wrong.notes.join(" ")).toContain("session 0199dd44-0000-7000-8000-000000000009");
});

test("a restart runs only on the session and tab the person confirmed, and one session named twice gets one plan", async () => {
    const { io, calls } = restartFake({ running: [true], accounts: ["work"], forbidIrreversible: true });
    const changed = await restartSession({
        query: "surface:21",
        options: {
            ...RESTART,
            account: "side",
            expect: { sessionId: "0199dd44-0000-7000-8000-000000000009", surface: "surface:21" },
        },
        io,
    });

    expect(changed).toMatchObject({ outcome: "refused", reason: "session-changed" });
    expect(acted(calls)).toEqual([]);

    const byId = (await inspectRestart({ query: "0199cc33", options: { account: "side" }, io })).plan;
    const bySurface = (await inspectRestart({ query: "surface:21", options: { account: "side" }, io })).plan;
    expect(distinctPlans([byId, bySurface])).toEqual([byId]);

    // Excluding the session by the second word holds it too, and naming it by either word selects it once.
    const byAlias = { ...bySurface, query: "workspace:9" };
    const queries = ["0199cc33", "workspace:9"];
    const excluded = selectRestartPlans({ plans: [byId, byAlias], queries, only: [], exclude: ["workspace:9"] });
    expect(excluded.plans).toEqual([]);

    const only = selectRestartPlans({ plans: [byId, byAlias], queries: [], only: ["workspace:9"], exclude: [] });
    expect(only.plans).toEqual([byId]);
    expect(only.named(byId)).toBe(true);
});

test("after a refused quit the same agent process gets its draft back, also when its command line names no session", async () => {
    // A session started as plain `claude` names no id, and after /clear the id on the command line is stale.
    for (const named of [null, "0199dd44-0000-7000-8000-000000000009"]) {
        const same = restartFake({
            running: [true],
            accounts: ["work"],
            prompts: [{ text: "also check the links" }, { text: "" }],
            sessions: [named],
        });
        same.io.sendExit = async () => {
            throw new Error(
                "cmux paste failed (1): the agent prompt holds text someone is typing, so nothing was sent"
            );
        };
        const report = await restartSession({
            query: "0199cc33",
            options: { ...RESTART, account: "side", accept: new Set<RestartWarning>(["prompt-drafted"]) },
            io: same.io,
        });

        expect(report).toMatchObject({ outcome: "refused", steps: { draftRestored: true } });
        expect(same.calls).toContain("draft also check the links");
    }
});

test("after a refused quit a new agent process that names no session gets no draft", async () => {
    const replaced = restartFake({
        running: [true],
        accounts: ["work"],
        prompts: [{ text: "also check the links" }, { text: "" }],
        sessions: [null],
        pids: [4001, 5002],
    });
    replaced.io.sendExit = async () => {
        throw new Error("cmux paste failed (1): the agent prompt holds text someone is typing, so nothing was sent");
    };
    const report = await restartSession({
        query: "0199cc33",
        options: { ...RESTART, account: "side", accept: new Set<RestartWarning>(["prompt-drafted"]) },
        io: replaced.io,
    });

    expect(report).toMatchObject({ outcome: "refused", steps: { draftRestored: false } });
    expect(report.notes.join(" ")).toContain("it was: also check the links");
    expect(replaced.calls.some((call) => call.startsWith("draft "))).toBe(false);
});

/** A shell prompt in a terminal 60 columns wide. `eats`: how many typed lines go to a widget and never show. */
function shellFake(input: { waiting?: string[]; eats?: number; above?: string }) {
    const prompt = "➜  app git:(main) ✗ ";
    const ran: string[] = [];
    const keys: string[] = [];
    let waiting = input.waiting ?? [];
    let eats = input.eats ?? 0;
    let above = input.above ?? "";
    let typed = "";
    let clock = 0;
    const terminal: SessionTerminal = {
        read: async () => `${above}${`${prompt}${typed}`.replace(/(.{60})/g, "$1\n")}`,
        write: async ({ keys: pressed = [] }) => {
            for (const key of pressed) {
                keys.push(typeof key === "string" ? key : "text");

                if (key === "ctrl+c") {
                    waiting = [];
                    typed = "";
                } else if (key === "enter") {
                    ran.push(typed);
                    above += `${prompt}${typed}\n`;
                    typed = "";
                } else if (typeof key !== "string") {
                    // Escape and the first letter are one key (Alt+C opens fzf's folder picker), and the rest is lost.
                    const lost = waiting.includes("escape") || eats > 0;
                    eats -= 1;
                    typed = lost ? "" : typed + key.text;
                }
            }
        },
    };
    const run = (line: string) =>
        runShellLine({
            terminal,
            line,
            now: () => clock,
            sleep: async (ms) => {
                clock += ms;
            },
        });

    return { run, ran, keys };
}

test("a resume line runs only once the prompt shows all of it, and keys that waited in the terminal cannot eat it", async () => {
    const line =
        "cd -- '/repo/app' && 'tools' 'claude' 'start' 'side' '--' '--resume' '0199cc33-0000-7000-8000-000000000003'";

    const waited = shellFake({ waiting: ["escape", "escape"] });
    await waited.run(line);
    expect(waited.ran).toEqual([line]);
    expect(waited.keys).toEqual(["ctrl+c", "text", "enter"]);

    // An older copy of the same line stands above the prompt: it does not count as the typed one.
    const eaten = shellFake({ eats: 1, above: `➜  app git:(main) ✗ ${line}\nResume this session with:\n` });
    await eaten.run(line);
    expect(eaten.ran).toEqual([line]);
    expect(eaten.keys).toEqual(["ctrl+c", "text", "ctrl+c", "text", "enter"]);

    const never = shellFake({ eats: 9 });
    await expect(never.run(line)).rejects.toThrow("did not show the line after 3 tries, so it was not run");
    expect(never.ran).toEqual([]);
    expect(never.keys.at(-1)).toBe("ctrl+c");
});

test("the launcher's account question counts only while it is open, not once it is answered or cancelled", () => {
    const question = claudeLaunch.quitQuestion;
    const pick = (mark: string, rest: string) =>
        `│\n${mark}  Launch Claude Code as which account? (best first, % left)\n│  ${rest}\n`;
    const swap = (mark: string, rest: string) => `│\n${mark}  Do you want to switch to another account?\n│  ${rest}\n`;

    expect(question?.shows.test(pick("◆", "❯ ● work   100%"))).toBe(true);
    expect(question?.shows.test(swap("◆", "● Yes / ○ No"))).toBe(true);
    expect(question?.shows.test(`${pick("◇", "work")}Starting Claude as work\n`)).toBe(false);
    expect(question?.shows.test(pick("■", "cancelled"))).toBe(false);
    expect(question?.shows.test(swap("◇", "No"))).toBe(false);
});

test("a session that quit and did not come back is down; one that never quit, or came back, is not", async () => {
    const lost = restartFake({ running: QUITS_AND_RESUMES, accounts: ["work", "side"] });
    lost.io.typeLine = async () => {
        throw new Error("the prompt did not show the line after 3 tries, so it was not run");
    };
    const options = { ...RESTART, account: "side" };
    const down = await restartSession({ query: "0199cc33", options, io: lost.io });
    expect(down).toMatchObject({ outcome: "partial", reason: "not-resumed", steps: { resumeTyped: false } });
    expect(down.notes.join(" ")).toContain("'start' 'side' '--' '--resume'");
    expect(leftDown(down)).toBe(true);

    const back = restartFake({ running: QUITS_AND_RESUMES, accounts: ["work", "side"] });
    expect(leftDown(await restartSession({ query: "0199cc33", options, io: back.io }))).toBe(false);

    const kept = restartFake({ running: [true], accounts: ["work"], exitQuestions: [["shell · bun wait.ts"], null] });
    expect(leftDown(await restartSession({ query: "0199cc33", options, io: kept.io }))).toBe(false);
});
