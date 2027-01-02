/** `aiUsage`: what the AI accounts of this Mac did for the owner's work, what it cost, and what stands still. */
import type { Database } from "bun:sqlite";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { UsageQueryError } from "@genesiscz/utils/ai/usage/contract/errors";
import { type ResolvedWindow, resolveWindow } from "@genesiscz/utils/ai/usage/contract/window";
import type { UsageEvent } from "@genesiscz/utils/ai/usage/types";
import type { Fix } from "@genesiscz/utils/genesis-tools/actions/define";
import { workIntakeRunCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { errorDiagnostic, failReply, okReply, type Reply } from "@genesiscz/utils/output/reply";
import { type IntegrationPort, integrationOff } from "../integrations/doors";
import { intakeStore } from "../integrations/state";
import type { WorkContext } from "../service";
import { foundUnaccepted } from "../store/rows";
import { foldRuns, pageOf, type RawRun, windowOf } from "./runs";
import type { AiHeld, AiItem, AiPause, AiRun, AiRunKind, AiUsageResult } from "./shapes";
import { Accounts, type AgentCall, type AgentSession, agentSource, callSource, stopSource } from "./sources";

/** What a machine knows about its AI accounts. A test gives its own. */
export interface AiUsagePort {
    /** The log of the calls that tools made, the oldest first. */
    calls(window: { from: Date; to: Date }): Promise<readonly UsageEvent[]>;
    accounts(): Promise<readonly AccountEntry[]>;
    /** What these agent sessions used in the window. */
    agents(ask: { from: Date; to: Date; now: Date; sessions: ReadonlySet<string> }): Promise<readonly AgentCall[]>;
}

export interface AiUsageAsk {
    since?: string;
    until?: string;
    tz?: string;
    kind?: AiRunKind;
    source?: string;
    account?: string;
    model?: string;
    outcome?: AiRun["outcome"];
    limit?: number;
    before?: string;
}

const LIMIT = 50;
const VERB = "aiUsage";

interface TouchRow {
    session: string;
    harness: string | null;
    title: string | null;
    item: string;
    ts: string | null;
}

/** The sessions that changed an item in this time, and those that hold one now. */
function agentSessions(db: Database, { from, to }: { from: Date; to: Date }): AgentSession[] {
    const rows = db
        .query<TouchRow, [string, string]>(
            `SELECT json_extract(actor, '$.sessionId') AS session, json_extract(actor, '$.harness') AS harness,
                    json_extract(actor, '$.sessionTitle') AS title, item, ts
             FROM changes
             WHERE ts >= ? AND ts < ? AND json_extract(actor, '$.kind') = 'agent' AND session IS NOT NULL
             UNION ALL
             SELECT session_id, json_extract("by", '$.harness'), json_extract("by", '$.sessionTitle'), item, NULL
             FROM claims WHERE active = 1 AND session_id IS NOT NULL
             ORDER BY ts`
        )
        .all(from.toISOString(), to.toISOString());
    const sessions = new Map<string, AgentSession & { items: Map<string, number[]> }>();

    for (const { session, harness, title, item, ts } of rows) {
        const known = sessions.get(session) ?? {
            id: session,
            harness: harness ?? "agent",
            title: null,
            touched: [],
            items: new Map<string, number[]>(),
        };
        sessions.set(session, known);
        known.title = title ?? known.title;
        const times = known.items.get(item) ?? [];
        // The newest touch stands first in the log.
        known.items.delete(item);
        known.items.set(item, ts === null ? times : [...times, Date.parse(ts)]);
    }

    return [...sessions.values()].map(({ items, ...session }) => ({
        ...session,
        touched: [...items].reverse().map(([item, at]) => ({ item, at })),
    }));
}

function itemReader(db: Database): (ids: readonly string[]) => AiItem[] {
    const known = new Map<string, AiItem | null>();
    const read = db.query<Omit<AiItem, "unaccepted"> & { found: number }, [string]>(
        `SELECT id, title, project, state, json_extract(fields, '$.origin') IS NOT NULL AS found FROM items WHERE id = ?`
    );
    const itemOf = (id: string): AiItem | null => {
        const row = read.get(id);

        if (row === null) {
            return null;
        }

        const { found, ...item } = row;
        return foundUnaccepted(db, id, found === 1) ? { ...item, unaccepted: true } : item;
    };
    return (ids) =>
        ids.flatMap((id) => {
            const item = known.has(id) ? known.get(id) : itemOf(id);
            known.set(id, item ?? null);
            return item ? [item] : [];
        });
}

/** The items that each integration made, with the time. */
function filedReader(db: Database, { from, to }: { from: Date; to: Date }) {
    const rows = db
        .query<{ actor: string; item: string; ts: string }, [string, string]>(
            `SELECT json_extract(actor, '$.harness') AS actor, item, ts FROM changes
             WHERE kind = 'created' AND ts >= ? AND ts < ? AND json_extract(actor, '$.harness') LIKE 'intake:%' ORDER BY ts DESC`
        )
        .all(from.toISOString(), to.toISOString());
    return (integration: string, start: number, until: number) =>
        rows
            .filter(({ actor, ts }) => {
                const at = Date.parse(ts);
                return actor === `intake:${integration}` && at >= start && at < until;
            })
            .map(({ item }) => item);
}

/** With no repair of its own, a read now tries again, and that also opens the window that waits for a yes. */
function repairOf(integration: string, fix: Fix | null): AiPause["fix"] {
    const again = workIntakeRunCommand(integration, "--force");
    return fix === null
        ? { command: again, sentence: "Read it now.", reads: true }
        : { command: fix.command, sentence: fix.sentence, reads: fix.command === again };
}

function standsNow(
    { db, now }: { db: Database; now: Date },
    port: IntegrationPort | undefined
): { pauses: AiPause[]; held: AiHeld[] } {
    const store = intakeStore(db);
    const off = integrationOff(port);
    const on = (port?.table() ?? []).filter(({ id }) => !off(id));
    const pauses = on.flatMap(({ id, label }): AiPause[] => {
        const { outcome, problem, lastRun, lastRead } = store.peek(id);

        if (outcome !== "blocked" && outcome !== "failed") {
            return [];
        }

        const stop = store.stop(id);
        return [
            {
                integration: id,
                label,
                outcome,
                since: stop?.from ?? (lastRun ?? now).toISOString(),
                lastRead: lastRead?.at ?? null,
                why: problem ?? "The last read broke and did not say why.",
                fix: repairOf(id, stop?.fix ?? null),
            },
        ];
    });
    const held = on.flatMap(({ id, label }): AiHeld[] => {
        const until = store.heldUntil(id, now);
        return until === null ? [] : [{ integration: id, label, until }];
    });
    return { pauses, held };
}

function notesOf(raw: readonly RawRun[], calls: readonly AgentCall[], runs: readonly AiRun[]): string[] {
    const notes: string[] = [];
    const sum = (count: (run: AiRun) => number) => runs.reduce((all, run) => all + count(run), 0);
    const unpriced = sum((run) => run.unpriced);

    if (raw.some(({ source }) => source.kind === "agent")) {
        notes.push(
            "An agent counts with everything its session used on that day, also for other things than the items beside it. An agent that touched no work item is not counted."
        );
    }

    if (calls.some(({ account, approximate }) => account !== null && approximate)) {
        notes.push("A session that changed its account counts in full for the last one.");
    }

    if (unpriced > 0) {
        notes.push(
            `${unpriced} ${unpriced === 1 ? "call has" : "calls have"} no known price, so the sums leave them out.`
        );
    }

    if (runs.some((run) => run.calls > run.timed && run.session === null)) {
        notes.push("A call from before 1 January 2027 does not say how long it took.");
    }

    return notes;
}

function windowAsked(ask: AiUsageAsk, now: Date): ResolvedWindow | { refused: string } {
    try {
        return resolveWindow({ since: ask.since, until: ask.until, tz: ask.tz }, { now, defaultSince: "7d" });
    } catch (error) {
        if (error instanceof UsageQueryError) {
            return { refused: error.message };
        }

        throw error;
    }
}

export async function aiUsage(
    ask: AiUsageAsk,
    { ctx, now }: { ctx: WorkContext; now: Date }
): Promise<Reply<AiUsageResult>> {
    const port = ctx.ports.aiUsage;

    if (port === undefined) {
        const message = "This store does not know the AI accounts of a Mac. Ask the store of the Mac itself.";
        return failReply(VERB, [errorDiagnostic("AI_USAGE_MISSING", message)]);
    }

    const asked = windowAsked(ask, now);

    if ("refused" in asked) {
        return failReply(VERB, [errorDiagnostic("BAD_WINDOW", asked.refused, "since")]);
    }

    const { from, to } = asked;
    const window = windowOf(asked);
    const sessions = agentSessions(ctx.db, asked);
    const [events, entries, agentCalls] = await Promise.all([
        port.calls({ from, to }),
        port.accounts(),
        port.agents({ from, to, now, sessions: new Set(sessions.map(({ id }) => id)) }),
    ]);
    const accounts = new Accounts(entries);
    const labels = new Map((ctx.ports.integrations?.table() ?? []).map(({ id, label }) => [id, label]));
    const itemsOf = itemReader(ctx.db);
    const raw = [
        ...callSource({ events, accounts, labels, itemsOf, filed: filedReader(ctx.db, asked) }),
        ...agentSource({ sessions, calls: agentCalls, accounts, itemsOf, tz: window.tz, now: now.getTime() }),
        ...stopSource(intakeStore(ctx.db).stops(asked), labels, Math.min(now.getTime(), to.getTime())),
    ];
    const sources = new Map(raw.map(({ source }) => [source.id, source]));
    const { cells, runs } = foldRuns(raw, accounts.known, window);
    const anyCall = ask.account === undefined && ask.model === undefined;
    // One call has both the account and the model, as a cell does; a run can use them apart.
    const used = new Set(
        raw
            .filter(
                ({ calls }) =>
                    anyCall ||
                    calls.some(
                        ({ account, model }) =>
                            (ask.account === undefined || account === ask.account) &&
                            (ask.model === undefined || model === ask.model)
                    )
            )
            .map(({ id }) => id)
    );
    const matching = runs.filter(
        (run) =>
            (ask.kind === undefined || sources.get(run.source)?.kind === ask.kind) &&
            (ask.source === undefined || run.source === ask.source) &&
            used.has(run.id) &&
            (ask.outcome === undefined || run.outcome === ask.outcome)
    );
    const page = pageOf(matching, { before: ask.before, limit: ask.limit ?? LIMIT });
    const { kind, source, account, model, outcome } = ask;
    const only = { kind, source, account, model, outcome };
    return okReply(VERB, {
        window,
        ...(Object.values(only).some((value) => value !== undefined) ? { only } : {}),
        ...standsNow({ db: ctx.db, now }, ctx.ports.integrations),
        sources: [...sources.values()].sort((a, b) => a.title.localeCompare(b.title)),
        accounts: [...accounts.known.values()].sort((a, b) => a.name.localeCompare(b.name)),
        cells,
        runs: page.runs,
        matching: matching.length,
        next: page.next,
        notes: notesOf(raw, agentCalls, runs),
    });
}
