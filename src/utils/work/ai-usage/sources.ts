/** Where the AI runs come from: the log of calls, the agent sessions, and the times in which an integration stood still. */

import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { harnessDrivers, harnessOfRuntimeAgent } from "@genesiscz/utils/ai/providers/harness-index";
import { accountOf, costsOf } from "@genesiscz/utils/ai/usage/call-accounts";
import { type CallRun, callRuns } from "@genesiscz/utils/ai/usage/call-runs";
import { spendBucketKey } from "@genesiscz/utils/ai/usage/series-keys";
import { failureOf, type TokenSplit, tokenSplitOf } from "@genesiscz/utils/ai/usage/tokens";
import type { UsageEvent } from "@genesiscz/utils/ai/usage/types";
import type { IntakeStop } from "../integrations/state";
import type { AiCall, RawRun } from "./runs";
import type { AiAccount, AiItem, AiSource } from "./shapes";

/** An agent that says nothing for so long did not work in that time. */
const PAUSE_MS = 5 * 60_000;
/** An agent whose newest answer is younger than this can still be at work. */
const AT_WORK_MS = 10 * 60_000;
const INTAKE_APP = "work-intake";
const READ_USE = "read-";
const REMINDER_USE = "reminder";

/** One answer that a model gave to an agent session of this Mac. */
export interface AgentCall {
    /** The lead session, also for what its sub-agents used. */
    session: string;
    at: number;
    model: string | null;
    tokens: TokenSplit;
    usd: number | null;
    /** null: nobody knows which account ran it. */
    account: { id: string; name: string; provider: string } | null;
    /** The account is the last one that the session used, and an earlier part could be of another. */
    approximate: boolean;
}

/** An agent session that changed or held an item. */
export interface AgentSession {
    id: string;
    harness: string;
    title: string | null;
    /** What it worked on, each with the times of its changes. An item that it only holds has none. */
    touched: { item: string; at: number[] }[];
}

/** The accounts that the runs name, filled while they are read. */
export class Accounts {
    readonly known = new Map<string, AiAccount>();

    constructor(private readonly entries: readonly AccountEntry[]) {}

    ofCall(event: UsageEvent): string {
        const entry = accountOf(event, this.entries);
        return this.keep({
            id: entry?.id ?? event.accountId,
            name: entry?.name ?? event.accountId,
            provider: entry?.provider ?? event.provider,
            costs: costsOf(entry, event.provider),
        });
    }

    ofAgent(account: AgentCall["account"], harness: string): string {
        if (account === null) {
            return this.keep({
                id: `unknown:${harness}`,
                name: `${harnessName(harness)}, account not known`,
                provider: harness,
                costs: "unknown",
            });
        }

        const entry = accountOf({ accountId: account.id, provider: account.provider }, this.entries);
        return this.keep({
            id: entry?.id ?? account.id,
            name: entry?.name ?? account.name,
            provider: entry?.provider ?? account.provider,
            costs: costsOf(entry, account.provider),
        });
    }

    private keep(account: AiAccount): string {
        this.known.set(account.id, account);
        return account.id;
    }
}

const driverOf = (harness: string) => harnessDrivers().find(({ id }) => id === harnessOf(harness));
/** The journal names one harness in two ways. */
const harnessOf = (harness: string) => harnessOfRuntimeAgent(harness) ?? harness;
const harnessName = (harness: string) => driverOf(harness)?.identity.label ?? wordsOf(harness);

/** "reply-check" as a person reads it. */
function wordsOf(id: string): string {
    const words = id.replaceAll("-", " ").replace(/\bai\b/g, "AI");
    return words.charAt(0).toUpperCase() + words.slice(1);
}

function sourceOf({ app, use }: CallRun, labels: ReadonlyMap<string, string>): AiSource {
    if (app === INTAKE_APP && use?.startsWith(READ_USE)) {
        return integrationSource(use.slice(READ_USE.length), labels);
    }

    if (app === "work" && use === REMINDER_USE) {
        return { id: "reminders", kind: "answer", title: "Reminders" };
    }

    if (app === "brain") {
        return { id: "brain", kind: "answer", title: "Brain answers" };
    }

    return { id: `tool:${app}`, kind: "tool", title: wordsOf(app) };
}

const integrationSource = (id: string, labels: ReadonlyMap<string, string>): AiSource => ({
    id: `integration:${id}`,
    kind: "integration",
    title: labels.get(id) ?? wordsOf(id),
});

export interface CallSourceAsk {
    events: readonly UsageEvent[];
    accounts: Accounts;
    labels: ReadonlyMap<string, string>;
    itemsOf(ids: readonly string[]): AiItem[];
    /** The items that an integration filed from one time until the other. */
    filed(integration: string, from: number, until: number): readonly string[];
}

/** An agent session that went through the ai-proxy stands in its own transcript too, and it must not count twice. */
const isAgentsOwn = ({ meta }: UsageEvent) => meta?.kind === "proxy-request" && meta.client === "session";

/** The runs of the call log. The items that a read brought are those filed before the next read of the same source. */
export function callSource({ events, accounts, labels, itemsOf, filed }: CallSourceAsk): RawRun[] {
    const runs = callRuns(events.filter((event) => !isAgentsOwn(event))).map((run) => ({
        run,
        source: sourceOf(run, labels),
        at: Date.parse(run.events[0].at),
    }));
    const nextOf = new Map<string, number>();
    const untilOf = new Map<CallRun, number>();

    for (const { run, source, at } of runs.toSorted((a, b) => b.at - a.at)) {
        untilOf.set(run, nextOf.get(source.id) ?? Number.POSITIVE_INFINITY);
        nextOf.set(source.id, at);
    }

    return runs.map(({ run, source, at }): RawRun => {
        const last = run.events.at(-1) ?? run.events[0];
        const why = failureOf(last);
        const found =
            source.kind === "integration"
                ? filed(source.id.slice("integration:".length), at, untilOf.get(run) ?? Number.POSITIVE_INFINITY)
                : run.items;
        return {
            id: run.id,
            source,
            about: run.about === "" ? "The tool did not write what this call was for." : run.about,
            startedBy: run.startedBy,
            reads: run.reads,
            calls: run.events.map((event) => callOf(event, accounts)),
            at,
            endedAt: Date.parse(last.at),
            outcome: why === null ? "done" : "failed",
            why,
            items: itemsOf(found),
            session: null,
        };
    });
}

function callOf(event: UsageEvent, accounts: Accounts): AiCall {
    const failed = failureOf(event) !== null;
    const tokens = tokenSplitOf(event);
    const spent = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    return {
        at: Date.parse(event.at),
        account: accounts.ofCall(event),
        model: event.modelId,
        tokens,
        // A request that broke before a token was used cost nothing, and that is known.
        usd: event.costUsd ?? (failed && spent === 0 ? 0 : null),
        failed,
        ms: typeof event.meta?.ms === "number" ? event.meta.ms : null,
    };
}

export interface AgentSourceAsk {
    sessions: readonly AgentSession[];
    calls: readonly AgentCall[];
    accounts: Accounts;
    itemsOf(ids: readonly string[]): AiItem[];
    tz: string;
    now: number;
}

/** One run for each day of an agent session, because one session can work for a week. */
export function agentSource({ sessions, calls, accounts, itemsOf, tz, now }: AgentSourceAsk): RawRun[] {
    const dayOf = (at: number) => spendBucketKey(new Date(at).toISOString(), "day", tz);
    const callsOf = Map.groupBy(
        calls.toSorted((a, b) => a.at - b.at),
        ({ session }) => session
    );
    return sessions.flatMap((session) => {
        const own = callsOf.get(session.id) ?? [];
        const source: AiSource = {
            id: `agent:${harnessOf(session.harness)}`,
            kind: "agent",
            title: harnessName(session.harness),
        };
        // Sub-agents answer at the same time, so the time is that of the whole session and never a sum of them.
        const timed = own.map((call, index): AiCall => {
            const gap = index === 0 ? Number.POSITIVE_INFINITY : call.at - own[index - 1].at;
            return {
                at: call.at,
                account: accounts.ofAgent(call.account, session.harness),
                model: call.model ?? "not known",
                tokens: call.tokens,
                usd: call.usd,
                failed: false,
                ms: gap <= PAUSE_MS ? gap : null,
            };
        });
        return [...Map.groupBy(timed, ({ at }) => dayOf(at))].map(([day, ofDay]): RawRun => {
            const on = session.touched.filter(({ at }) => at.some((one) => dayOf(one) === day));
            const worked = on.length > 0 ? on : session.touched;
            const endedAt = ofDay[ofDay.length - 1].at;
            return {
                id: `agent:${session.id}:${day}`,
                source,
                about: session.title ?? "An agent session with no title.",
                startedBy: null,
                reads: null,
                calls: ofDay,
                at: ofDay[0].at,
                endedAt,
                outcome: now - endedAt < AT_WORK_MS ? "running" : "done",
                why: null,
                items: itemsOf(worked.map(({ item }) => item)),
                session: { id: session.id, harness: harnessOf(session.harness), title: session.title },
            };
        });
    });
}

/** The times without a read are rows of the log too, so a gap in a chart has its reason beside it. */
export function stopSource(stops: readonly IntakeStop[], labels: ReadonlyMap<string, string>, now: number): RawRun[] {
    return stops.map(({ id, integration, from, to, outcome, problem }): RawRun => {
        const source = integrationSource(integration, labels);
        const failed = outcome === "failed";
        return {
            id: `stop:${id}`,
            source,
            about: failed ? `${source.title} could not be read.` : `${source.title} stood still.`,
            startedBy: null,
            reads: null,
            calls: [],
            at: Date.parse(from),
            endedAt: to === null ? now : Date.parse(to),
            outcome: failed ? "failed" : "waits",
            why: problem,
            items: [],
            session: null,
        };
    });
}
