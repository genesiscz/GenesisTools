import type { PolicyClass } from "@app/dev-dashboard/contract/endpoint-table";
import { isAccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import type { TranscriptProvider } from "@genesiscz/utils/ai/transcripts/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { hoursArg, limitArg } from "../../commands/agents-args";

/**
 * One hub capability: its input check, defaults, policy class and typed run, in one module that two adapters mount.
 * The hub door (`src/hub/server/doors`) keeps the CLI's argv grammar and prints the result as the CLI would; the
 * gateway (`src/dev-dashboard/server/routes/gateway.ts`) serves it over HTTP to the phone. Neither restates the
 * parse, the defaults or the error map. The commander keeps its own wider grammar (`procs --stop`, human renderers).
 */

/** Why a capability refused. A closed set: the door prints the message, the gateway maps the code to a status. */
export type CapabilityRefusalCode = "bad-input" | "not-found";

export class CapabilityRefusedError extends Error {
    constructor(
        readonly code: CapabilityRefusalCode,
        message: string
    ) {
        super(message);
        this.name = "CapabilityRefusedError";
    }
}

/**
 * The door rules as checked data. Each literal `false` is a type: a capability that is TCC-gated, interactive, spends
 * a credential (an OAuth refresh) or starts a long-lived child does not compile into this table. A write must be
 * idempotent (keyed or set, never appended), because a dropped connection replays it.
 */
export interface DoorRules {
    readonly tccGated: false;
    readonly interactive: false;
    readonly spendsCredential: false;
    readonly startsLongLivedChild: false;
    readonly writes: "none" | "idempotent";
}

const READ_ONLY: DoorRules = {
    tccGated: false,
    interactive: false,
    spendsCredential: false,
    startsLongLivedChild: false,
    writes: "none",
};

export interface HubCapability<I = unknown, O = unknown> {
    policy: PolicyClass;
    rules: DoorRules;
    /** Checks a loose input (an HTTP query, a parsed argv) and fills the defaults. Throws `CapabilityRefusedError`. */
    parse(input: Readonly<Record<string, unknown>>): I;
    run(input: I, ctx: { signal: AbortSignal }): Promise<O>;
}

function text(input: Readonly<Record<string, unknown>>, key: string): string | undefined {
    const value = input[key];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * The largest transcript page the gateway serves. An unbounded limit would hydrate a whole large session in the
 * dashboard process; the hub's own door does not parse through here. The cap bounds the page; the gateway's newest
 * turns (`tail`) also bound the read to the end of the file when the transcript has no turn index.
 */
export const TRANSCRIPT_PAGE_MAX = 500;

/** A CLI-style value as its text: a typed caller may send a number (`{ limit: 5 }`) where the query sends "5". */
function argText(input: Readonly<Record<string, unknown>>, key: string): string | undefined {
    const value = input[key];
    return typeof value === "number" && Number.isFinite(value) ? String(value) : text(input, key);
}

function wholeNumber(input: Readonly<Record<string, unknown>>, key: string, fallback?: number): number | undefined {
    const value = input[key];

    if (value === undefined || value === "") {
        return fallback;
    }

    const parsed = typeof value === "number" ? value : Number(value);

    if (!Number.isInteger(parsed) || parsed < 0) {
        throw new CapabilityRefusedError("bad-input", `${key} must be a whole number`);
    }

    return parsed;
}

function list(input: Readonly<Record<string, unknown>>, key: string): string[] {
    const value = input[key];
    const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
    return raw
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter(Boolean);
}

/** A CLI-style parser (`hoursArg`, `limitArg`) as a refusal instead of a commander error. */
function parsedWith<T>(raw: string | undefined, key: string, parse: (raw: string) => T): T | undefined {
    if (raw === undefined) {
        return undefined;
    }

    try {
        return parse(raw);
    } catch (err) {
        throw new CapabilityRefusedError("bad-input", `${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
}

export interface AgentsInput {
    hours?: number;
    limit?: number;
    session?: string;
    agent?: string;
    /** With `session`: its codex and grok workers only. The hub's door sets it; the gateway has no caller for it. */
    workersOnly?: boolean;
}

export interface TranscriptInput {
    query: string;
    limit: number;
    offset?: number;
    provider?: TranscriptProvider;
    /**
     * The newest turns only, without session-wide positions: a large transcript without a turn index is read from its
     * end (`transcriptTailEnvelope`), not parsed whole. The gateway asks for it when it gives no offset; the hub's door
     * leaves it off, because its paging and live follow need `turnCount` and a session-wide `nextOffset`.
     */
    tail?: boolean;
}

/** Every hub capability the gateway serves. A new one is one entry; the gateway route and the door read this table. */
export const HUB_CAPABILITIES = {
    /** `hub forecast --json`: when each AI account's windows run out (recorded snapshots only, never fetches). */
    forecast: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { buildForecast } = await import("@genesiscz/utils/ai/usage/forecast/forecast");
            return buildForecast({});
        },
    } satisfies HubCapability<Record<string, never>>,

    /** `hub procs --json`: the agent process monitor's list; a stop stays a CLI process (a write and a confirmation). */
    procs: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { readProcsReport } = await import("../procs/sources");
            return readProcsReport({ energy: false });
        },
    } satisfies HubCapability<Record<string, never>>,

    /** `hub stuck check --json --session <id…>`: the verdicts the session badge shows, with the saved thresholds. */
    stuck: {
        policy: "read",
        rules: READ_ONLY,
        parse(input) {
            const sessionIds = list(input, "sessions");

            if (sessionIds.length === 0 || sessionIds.some((id) => id.startsWith("-"))) {
                throw new CapabilityRefusedError("bad-input", "sessions: one or more full session ids");
            }

            return { sessionIds };
        },
        async run({ sessionIds }, { signal }) {
            signal.throwIfAborted();
            const { readStuckThresholds } = await import("../insights/stuck");
            const { stuckSessions } = await import("../insights/index");
            const thresholds = readStuckThresholds();
            const sessions = await stuckSessions({ sessionIds, thresholds });
            return { thresholds, checked: sessions.length, sessions };
        },
    } satisfies HubCapability<{ sessionIds: string[] }>,

    /** `hub agents --json [--session s] [--since d] [--limit n] [--agent id]`: the live agent tree, or one agent. */
    agents: {
        policy: "read",
        rules: READ_ONLY,
        parse(input): AgentsInput {
            return {
                hours: parsedWith(argText(input, "since"), "since", hoursArg),
                limit: parsedWith(argText(input, "limit"), "limit", limitArg),
                session: text(input, "session"),
                agent: text(input, "agent"),
            };
        },
        async run(input: AgentsInput, { signal }) {
            signal.throwIfAborted();
            const agents = await import("../agents/index");

            if (!input.agent) {
                return agents.hubAgents(input);
            }

            const detail = await agents.hubAgent({ ...input, agent: input.agent });

            if (!detail) {
                const where = input.session ? ` under session ${input.session}` : " in the window";
                throw new CapabilityRefusedError("not-found", `No agent ${input.agent}${where}`);
            }

            return detail;
        },
    } satisfies HubCapability<AgentsInput>,

    /**
     * `hub board --json`: every live Claude, Codex and Grok session with its phase, stuck verdict, project, account,
     * model, newest prompt and folded sub-agents and workers (the phone's agents board, F9).
     */
    board: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { agentsBoard } = await import("../board/index");
            return agentsBoard();
        },
    } satisfies HubCapability<Record<string, never>>,

    /** `hub ping --json`: the sessions the Mac watches for "ping me when done" (F15). Read only. */
    pings: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { listPings } = await import("../ping/index");
            return listPings();
        },
    } satisfies HubCapability<Record<string, never>>,

    /**
     * `hub glance --json`: the phone's glance (F13, F16, F17, F18), its badge, widgets and Live Activity numbers. Read
     * only: it mints no act token and fetches no account.
     */
    glance: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { buildGlance } = await import("../glance/index");
            return buildGlance();
        },
    } satisfies HubCapability<Record<string, never>>,

    /**
     * `hub approvals --json`: every tool call that waits for allow or deny, with its exact command, file changes or
     * plan (the phone's Approvals screen, F8). Read only; the answer is its own keyed-write route.
     */
    approvals: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { listPendingApprovals } = await import("../approvals/index");
            return { pending: await listPendingApprovals() };
        },
    } satisfies HubCapability<Record<string, never>>,

    /** `hub gates --json`: what waits on the Mac's Touch ID (the phone's waiting card, F22). Read only. */
    gates: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { gateLedger } = await import("../gates/index");
            return gateLedger();
        },
    } satisfies HubCapability<Record<string, never>>,

    /**
     * `hub launch --json`: the harnesses, their accounts ranked by headroom and the repos the phone's New agent sheet
     * offers (F21). Cached usage readings only: no account is fetched, so no refresh token is spent.
     */
    launch: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { launchOptions } = await import("../launch/index");
            return launchOptions();
        },
    } satisfies HubCapability<Record<string, never>>,

    /** `hub brief --json`: the stored morning brief (F29). Read only: the daemon task builds it, this asks Waze nothing. */
    brief: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { readBrief } = await import("../brief/index");
            return readBrief();
        },
    } satisfies HubCapability<Record<string, never>>,

    /**
     * `hub timesheet --json [--date d]`: the Clarity week of a day as the phone's Friday swipe shows it (F27). It reads
     * Clarity and the time logs; it writes nothing (the fill is its own keyed route).
     */
    timesheet: {
        policy: "read",
        rules: READ_ONLY,
        parse(input) {
            const date = text(input, "date");

            if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
                throw new CapabilityRefusedError("bad-input", "date: YYYY-MM-DD");
            }

            return { date: date ?? new Date().toLocaleDateString("sv-SE") };
        },
        async run({ date }, { signal }) {
            signal.throwIfAborted();
            const { timesheetWeek } = await import("../timesheet/index");
            return timesheetWeek(date);
        },
    } satisfies HubCapability<{ date: string }>,

    /** `hub memos --json`: Voice Memos turned into actions (the phone's Memos screen, F28). Read only. */
    memos: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { listMemoActions } = await import("../memos/index");
            return listMemoActions();
        },
    } satisfies HubCapability<Record<string, never>>,

    /** `hub wake --json`: the wakeup relay this Mac is registered with (F26), login included. Read only. */
    wake: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { wakeRelay } = await import("../wake/index");
            return wakeRelay();
        },
    } satisfies HubCapability<Record<string, never>>,

    /** `hub watching --json`: every watch on the Mac in one list (the phone's Watching screen, F30). Read only. */
    watching: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { watching } = await import("../watching/index");
            return watching();
        },
    } satisfies HubCapability<Record<string, never>>,

    /** `ai sessions tail <q> --json [--limit N] [--offset N] [--provider P]`: one page of a session's transcript. */
    transcript: {
        policy: "read",
        rules: READ_ONLY,
        parse(input): TranscriptInput {
            const query = text(input, "query");
            const provider = text(input, "provider");

            if (!query) {
                throw new CapabilityRefusedError("bad-input", "query: a full session id or a transcript path");
            }

            if (provider !== undefined && !isAccountProviderAlias(provider)) {
                throw new CapabilityRefusedError("bad-input", `provider: unknown ${provider}`);
            }

            const limit = wholeNumber(input, "limit", 80) as number;

            if (limit < 1 || limit > TRANSCRIPT_PAGE_MAX) {
                throw new CapabilityRefusedError("bad-input", `limit must be between 1 and ${TRANSCRIPT_PAGE_MAX}`);
            }

            const offset = wholeNumber(input, "offset");
            return { query, limit, offset, provider, tail: offset === undefined };
        },
        async run(input: TranscriptInput, { signal }) {
            const { resolveTranscript } = await import("@genesiscz/utils/ai/transcripts/resolve");
            const { transcriptEnvelope } = await import("@genesiscz/utils/ai/transcripts/load");
            // A cancel stops the work at each stage: before resolving, and before reading the page.
            signal.throwIfAborted();
            const resolved = await resolveTranscript(input.query, {}, input.provider);
            signal.throwIfAborted();
            return transcriptEnvelope(
                resolved,
                { offset: input.offset, limit: input.limit },
                { boundedTail: input.tail === true }
            );
        },
    } satisfies HubCapability<TranscriptInput>,

    /** `hub prompts list --json`: the saved prompts with their `{{variables}}`, most used first. */
    prompts: {
        policy: "read",
        rules: READ_ONLY,
        parse: () => ({}),
        async run(_input, { signal }) {
            signal.throwIfAborted();
            const { listPrompts } = await import("../prompts");
            return listPrompts();
        },
    } satisfies HubCapability<Record<string, never>>,

    /**
     * `hub prompts prepare <name> [--session] [--var k=v]`: one saved prompt rendered for one session, each variable
     * with its value and source (F23). `vars` is a JSON object of given values.
     */
    promptPrepare: {
        policy: "read",
        rules: READ_ONLY,
        parse(input): { name: string; session?: string; vars: Record<string, string> } {
            const name = text(input, "name");

            if (!name) {
                throw new CapabilityRefusedError("bad-input", "name: the saved prompt's name");
            }

            const vars = parsedWith(text(input, "vars"), "vars", (raw) => {
                const parsed: unknown = SafeJSON.parse(raw, { strict: true });

                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                    throw new Error("a JSON object of name to value");
                }

                return Object.fromEntries(
                    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string")
                );
            });
            return { name, session: text(input, "session"), vars: vars ?? {} };
        },
        async run(input, { signal }) {
            signal.throwIfAborted();
            const { HubPromptError, preparePrompt } = await import("../prompts");

            try {
                return await preparePrompt(input);
            } catch (err) {
                if (err instanceof HubPromptError && (err.code === "not-found" || err.code === "ambiguous")) {
                    throw new CapabilityRefusedError(err.code === "not-found" ? "not-found" : "bad-input", err.message);
                }

                throw err;
            }
        },
    } satisfies HubCapability<{ name: string; session?: string; vars: Record<string, string> }>,

    /** `hub triage --json [--mine] [--limit n]`: the open PRs of the configured projects with readiness (F20). */
    prs: {
        policy: "read",
        rules: READ_ONLY,
        parse(input): { mine: boolean; limit: number } {
            const limit = wholeNumber(input, "limit", 30) as number;

            if (limit < 1 || limit > 100) {
                throw new CapabilityRefusedError("bad-input", "limit must be between 1 and 100");
            }

            return { mine: text(input, "mine") === "1" || input.mine === true, limit };
        },
        async run(input, { signal }) {
            signal.throwIfAborted();
            const { prTriage } = await import("../triage/index");
            return prTriage(input);
        },
    } satisfies HubCapability<{ mine: boolean; limit: number }>,

    /** A PR's checks and the failing step's log tail (F20). */
    prChecks: {
        policy: "read",
        rules: READ_ONLY,
        parse(input): { url: string } {
            const url = text(input, "url");

            if (!url) {
                throw new CapabilityRefusedError("bad-input", "url: the PR's web URL");
            }

            return { url };
        },
        async run(input, { signal }) {
            signal.throwIfAborted();
            const { prChecks } = await import("../triage/index");
            return prChecks(input);
        },
    } satisfies HubCapability<{ url: string }>,

    /** `hub widget snapshot --json [--selected key]`: what the notch widget shows, read once. */
    widgetSnapshot: {
        policy: "read",
        rules: READ_ONLY,
        parse: (input) => ({ selected: text(input, "selected") }),
        async run({ selected }, { signal }) {
            signal.throwIfAborted();
            const { widgetSnapshot } = await import("../widget/snapshot");
            const { oneShotWidgetSources } = await import("../widget/roster-cache");
            return widgetSnapshot({ selectedKey: selected, sources: await oneShotWidgetSources() });
        },
    } satisfies HubCapability<{ selected?: string }>,
} as const;

export type HubCapabilityName = keyof typeof HUB_CAPABILITIES;

/** Parses then runs one capability by name: the one call both adapters make. */
export async function runCapability(
    name: HubCapabilityName,
    input: Readonly<Record<string, unknown>>,
    ctx: { signal: AbortSignal }
): Promise<unknown> {
    const capability: HubCapability = HUB_CAPABILITIES[name];
    return capability.run(capability.parse(input), ctx);
}
