import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";

import { isInteractive, parseVariadic, suggestCommand, suggestEnumFlag } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { journalCoverageWarning } from "@genesiscz/utils/cmux/journal-coverage";
import { formatDateTime } from "@genesiscz/utils/date";
import { logger, out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { formatTable } from "@genesiscz/utils/table";

import type { Command } from "commander";
import { type AccountBudget, accountChoiceMessage, liveAccountBudgets } from "../lib/account-budgets";
import { liveJournalCoverage } from "../lib/journal-coverage-live";
import {
    type AccountChoice,
    pickSessionAccount,
    SESSION_AGENT_IDS,
    type SessionAgentId,
    sessionAgent,
} from "../lib/session-agents";
import { closeSession } from "../lib/session-close";
import { liveSessionCloseIO } from "../lib/session-close-live";
import { type ListedAgentSession, type SessionDetails, sessionInventory } from "../lib/session-inventory";
import {
    liveSessionIO,
    parseFocusFlag,
    resolveSessionRepo,
    type SessionNewIO,
    type SessionNewResult,
    startDevSession,
} from "../lib/session-new";
import {
    confirmedPlans,
    inspectRestart,
    leftDown,
    type RestartPlan,
    type RestartReport,
    restartSession,
    selectRestartPlans,
} from "../lib/session-restart";
import { liveSessionRestartIO } from "../lib/session-restart-live";
import { fileSessionStore, openSessions, type SessionProviderBlocks, type SessionStore } from "../lib/session-store";

const { log } = logger.scoped("cmux-session");

interface SessionNewFlags {
    repo?: string;
    account?: string;
    model?: string;
    prompt?: string;
    promptFile?: string;
    name?: string;
    viaTmux?: boolean;
    focus?: string | boolean;
    /** Commander's `--cross-messages` / `--no-cross-messages`: unset unless one of them is given. */
    crossMessages?: boolean;
    json?: boolean;
}

interface AccountSource {
    accounts: AccountChoice[];
}

export interface SessionNewDeps {
    io: SessionNewIO;
    store: SessionStore;
    accounts: () => Promise<AccountSource>;
    budgets: (agent: SessionAgentId, accounts: readonly AccountChoice[]) => Promise<AccountBudget[]>;
    /** The id a new session is started under when its agent takes one (Grok's `--session-id`). */
    sessionId: () => string;
}

async function liveAccounts(): Promise<AccountSource> {
    const config = await AiConfigStore.readOnly();
    return { accounts: config.accounts() };
}

/** Local time for people, with how long ago while it is recent; the JSON keeps the ISO instant. */
function activityLabel(iso: string | null | undefined): string {
    return iso ? formatDateTime(iso, { absolute: "datetime", relative: "two-days" }) : "-";
}

function blank(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}

function sessionSlug(value: string): string {
    return (
        value
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 32) || "repo"
    );
}

function printHuman(name: string, result: SessionNewResult, providers?: SessionProviderBlocks): void {
    out.println(`${name}  ${result.agent}  ${result.workspace}  ${result.surface}  ${result.window}`);
    out.println(result.cwd);

    if (providers?.grok) {
        out.println(`grok leader ${providers.grok.leader.socket}  session ${providers.grok.leader.sessionId}`);
    }

    if (result.tmuxSession) {
        out.println(`tmux ${result.tmuxSession}`);
    }

    out.println(result.command);
}

/** `tools cmux agents new <agent>`: a background workspace in the focused window, running that agent. */
export async function runSessionNew(
    agent: SessionAgentId,
    options: SessionNewFlags,
    deps: Partial<SessionNewDeps> = {}
): Promise<void> {
    const focus = parseFocusFlag(options.focus);

    if (!focus.ok) {
        out.error(
            suggestEnumFlag("tools cmux", "--focus", ["true", "false"], {
                subcommand: ["agents", "new", agent],
                given: focus.given,
            })
        );
        process.exitCode = 1;
        return;
    }

    const prompt = blank(options.prompt);
    const promptFile = blank(options.promptFile);

    if (prompt && promptFile) {
        out.error("pass only one of --prompt and --prompt-file");
        process.exitCode = 1;
        return;
    }

    const repo = options.repo?.trim();

    if (!repo) {
        out.error("--repo is required");
        process.exitCode = 1;
        return;
    }

    let absolutePrompt: string | undefined;

    if (promptFile) {
        absolutePrompt = resolve(promptFile);

        if (!existsSync(absolutePrompt) || !statSync(absolutePrompt).isFile()) {
            throw new Error(`no such prompt file: ${absolutePrompt}`);
        }
    }

    const io = deps.io ?? liveSessionIO();
    const store = deps.store ?? fileSessionStore();
    const source = await (deps.accounts ?? liveAccounts)();
    const requested = blank(options.account);

    if (!requested) {
        const enabled = source.accounts.filter(
            (entry) => entry.provider === sessionAgent(agent).provider && entry.enabled
        );
        const budgets = await (deps.budgets ?? liveAccountBudgets)(agent, enabled);
        out.error(
            accountChoiceMessage({
                agent,
                budgets,
                retry: suggestCommand(`tools cmux agents new ${agent}`, {
                    subcommand: ["agents", "new", agent],
                    add: ["--account", "<name>"],
                }),
            })
        );
        process.exitCode = 1;
        return;
    }

    const account = pickSessionAccount({ agent: sessionAgent(agent), accounts: source.accounts, requested });
    const cwd = resolveSessionRepo(repo, homedir(), process.cwd(), io.repoFs);
    const title = blank(options.name);
    const name = title ? sessionSlug(title) : `${agent}-${sessionSlug(basename(cwd))}-${io.nonce()}`;
    const model = blank(options.model);
    const pidFile = store.pidFile(name);
    const extras = sessionAgent(agent).launchExtras?.({
        account: account.name,
        sessionId: (deps.sessionId ?? randomUUID)(),
    });
    // The name check, the workspace and the record happen under one name lock: a second start with the same
    // --name in another process waits a moment, then fails instead of sharing this pid file.
    const result = await store.reserve(name, async () => {
        if (openSessions(store.read()).some((record) => record.name === name)) {
            throw new Error(`a session named "${name}" is already open; close it or pass another --name`);
        }

        const started = await startDevSession(
            {
                agent,
                repo: cwd,
                account: account.name,
                ...(model ? { model } : {}),
                pidFile,
                prompt,
                promptFile: absolutePrompt,
                crossMessages: options.crossMessages,
                ...(extras ? { agentArgs: extras.args } : {}),
                name: title,
                viaTmux: options.viaTmux === true,
                focus: focus.focus,
                home: homedir(),
                cwd: process.cwd(),
            },
            io
        );

        store.append({
            type: "created",
            name,
            agent,
            account: account.name,
            model: model ?? null,
            cwd: started.cwd,
            window: started.window,
            windowId: started.windowId,
            workspace: started.workspace,
            surface: started.surface,
            workspaceId: started.workspaceId,
            surfaceId: started.surfaceId,
            tmuxSession: started.tmuxSession,
            tmuxPane: started.tmuxPane,
            tmuxSessionCreatedMs: started.tmuxSessionCreatedMs,
            pidFile,
            command: started.command,
            createdAt: new Date().toISOString(),
            createdBy: "agents-new",
            ...(extras ? { providers: extras.providers } : {}),
        });

        return started;
    });

    log.debug({ name, agent, workspace: result.workspace, providers: extras?.providers }, "session recorded");

    if (options.json) {
        out.result({
            name,
            account: account.name,
            model: model ?? null,
            ...result,
            ...(extras ? { providers: extras.providers } : {}),
        });
    } else {
        printHuman(name, result, extras?.providers);
    }

    await out.flush();
}

interface CloseFlags {
    force?: boolean;
    killTmux?: boolean;
    grace?: string;
    dryRun?: boolean;
    json?: boolean;
}

async function runSessionClose(query: string, options: CloseFlags): Promise<void> {
    const grace = options.grace === undefined ? 10 : Number(options.grace);

    if (!Number.isFinite(grace) || grace < 0) {
        out.error(`--grace must be a non-negative number of seconds (got ${options.grace})`);
        process.exitCode = 2;
        return;
    }

    const report = await closeSession(
        query,
        { force: options.force, killTmux: options.killTmux, dryRun: options.dryRun, graceMs: grace * 1000 },
        liveSessionCloseIO(fileSessionStore())
    );

    if (options.json) {
        out.result(report);
    } else {
        out.println(
            `${report.outcome}  ${report.session}  ${report.workspace}${report.reason ? `  (${report.reason})` : ""}`
        );

        for (const note of report.notes) {
            out.println(`  ${note}`);
        }
    }

    if (report.outcome === "refused" || report.outcome === "partial") {
        process.exitCode = 1;
    }

    await out.flush();
}

interface RestartFlags {
    account?: string;
    fromAccount?: string;
    then?: string;
    force?: boolean;
    grace?: string;
    confirm?: boolean;
    onlySessions?: string[];
    excludeSessions?: string[];
    json?: boolean;
}

/** How long a resumed agent may take to show up in its tab: the launcher's account checks, then the agent's start. */
const RESTART_RESUME_MS = 60_000;

function restartLabel(plan: Pick<RestartPlan, "title" | "session" | "sessionId">): string {
    const id = plan.sessionId?.slice(0, 8);

    return plan.title ? `${plan.title}${id ? ` · ${id}` : ""}` : plan.session;
}

function restartAccounts(plan: Pick<RestartPlan, "fromAccount" | "account">): string {
    return plan.account && plan.fromAccount !== plan.account
        ? `${plan.fromAccount ?? "no account"} -> ${plan.account}`
        : (plan.account ?? "");
}

function restartState(plan: RestartPlan): string {
    if (plan.verdict === "refused") {
        return `refused (${plan.reason ?? "unknown"})`;
    }

    if (plan.verdict === "ready") {
        return plan.turnError === null ? "ready" : "ready, its last turn failed";
    }

    return plan.warnings.join(", ");
}

/** What a restart of this session would cost, as lines under its row: the draft as it stands, each running command, the notes. */
function restartDetails(plan: Pick<RestartPlan, "draft" | "running" | "notes">, now = Date.now()): string[] {
    const lines = plan.notes.map((note) => `  ${note}`);

    if (plan.draft !== null) {
        lines.push("  the draft:", ...plan.draft.split("\n").map((line) => `    | ${line}`));
    }

    for (const item of plan.running) {
        const age = item.startedAt === null ? "" : `  running ${Math.round((now - item.startedAt) / 60_000)} min`;
        lines.push(`    pid ${item.pid}${age}  ${item.command}`);
    }

    return lines;
}

/** The sessions whose turn had not ended, with the command that tells each one to go on, and one command for all. */
function continueLines(plans: readonly Pick<RestartPlan, "title" | "session" | "sessionId">[], lead: string): string[] {
    const ids = plans.flatMap((plan) => plan.sessionId ?? []);

    if (ids.length === 0) {
        return [];
    }

    const send = `${toolCommand("cmux", "agents", "send")} continue`;

    return [
        lead,
        ...plans.flatMap((plan) =>
            plan.sessionId
                ? [`  ${plan.sessionId}  ${plan.title ?? plan.session}`, `    ${send} ${plan.sessionId}`]
                : []
        ),
        ...(ids.length > 1 ? [`  all ${ids.length}: ${send} ${ids.join(" ")}`] : []),
    ];
}

/** A terminal: pick the sessions from the plan, look at each one that costs something, then confirm once. */
async function pickRestarts(plans: readonly RestartPlan[]): Promise<RestartPlan[]> {
    const able = plans.filter((plan) => plan.verdict !== "refused");

    if (able.length === 0) {
        return [];
    }

    const keyOf = (plan: RestartPlan) => plan.sessionId ?? plan.query;
    const picked = await p.multiselect({
        message: "Which sessions to restart? (space picks, enter goes on; one with a warning asks again)",
        options: able.map((plan) => ({
            value: keyOf(plan),
            label: restartLabel(plan),
            hint: `${restartState(plan)}  ${restartAccounts(plan)}`,
        })),
        initialValues: able.filter((plan) => plan.verdict === "ready").map(keyOf),
        required: false,
        cancel: "back",
    });

    if (p.isCancel(picked)) {
        return [];
    }

    const chosen: RestartPlan[] = [];

    for (const plan of able.filter((entry) => picked.includes(keyOf(entry)))) {
        if (plan.verdict === "needs-ok") {
            p.note(restartDetails(plan).join("\n"), `${restartLabel(plan)}: ${plan.warnings.join(", ")}`);
            const ok = await p.confirm({
                message: `Restart ${restartLabel(plan)} anyway?`,
                initialValue: false,
                cancel: "back",
            });

            if (p.isCancel(ok) || !ok) {
                continue;
            }
        }

        chosen.push(plan);
    }

    if (chosen.length === 0) {
        return [];
    }

    const go = await p.confirm({
        message: `Restart ${chosen.length} ${chosen.length === 1 ? "session" : "sessions"} now?`,
        initialValue: true,
        cancel: "back",
    });

    return p.isCancel(go) || !go ? [] : chosen;
}

async function runSessionRestart(queries: string[], options: RestartFlags): Promise<void> {
    const grace = options.grace === undefined ? 10 : Number(options.grace);

    if (!Number.isFinite(grace) || grace < 0) {
        out.error(`--grace must be a non-negative number of seconds (got ${options.grace})`);
        process.exitCode = 2;
        return;
    }

    const io = liveSessionRestartIO(fileSessionStore());
    const from = blank(options.fromAccount);
    const only = parseVariadic(options.onlySessions);
    const exclude = parseVariadic(options.excludeSessions);
    const targets = [...queries];

    if (from) {
        // Every agent session that runs on that account now, read from each agent's own process. The tab this command
        // runs in is never one of them: `adopt` leaves it out.
        const inventory = await sessionInventory({ readScreen: false });

        for (const session of [...inventory.recorded, ...inventory.adoptable]) {
            const subject = session.sessionId ? await io.adopt?.(session.sessionId) : null;

            if (subject && (await io.liveAccount(subject)) === from) {
                targets.push(subject.sessionId);
            }
        }
    }

    const unique = [...new Set(targets)];

    if (unique.length === 0) {
        out.error(
            from
                ? `no agent session in another tab runs on account ${from}`
                : `name a session, or every session of an account: ${toolCommand("cmux", "agents", "restart")} --from-account <name> --account <name>`
        );
        process.exitCode = 1;
        return;
    }

    const inspected: RestartPlan[] = [];

    for (const query of unique) {
        inspected.push((await inspectRestart({ query, options: { account: blank(options.account) }, io })).plan);
    }

    // A session id and its surface name one session: it gets one plan, so a confirmed run never restarts it twice.
    // A session the person named is one they looked at: its warnings are accepted with --confirm.
    const { plans, named } = selectRestartPlans({ plans: inspected, queries, only, exclude });
    // A turn a restart cuts, or one an error (a usage limit) ended before it: either way the work waits for a "continue".
    const unfinished = (plan: Pick<RestartPlan, "warnings" | "turnError">) =>
        plan.warnings.includes("turn-unfinished") || plan.turnError !== null;

    if (!options.json) {
        for (const plan of plans) {
            out.println(
                `${restartState(plan)}  ${restartLabel(plan)}  ${plan.surface ?? ""}  ${restartAccounts(plan)}`
            );

            for (const line of restartDetails(plan)) {
                out.println(line);
            }
        }

        for (const line of continueLines(
            plans.filter(unfinished),
            "A turn did not finish in these (it still runs, or an error such as a usage limit ended it); after a restart, tell each one to go on:"
        )) {
            out.println(line);
        }
    }

    let chosen: RestartPlan[];
    let held: RestartPlan[] = [];

    if (options.confirm) {
        ({ chosen, held } = confirmedPlans(plans, { force: options.force, named }));
    } else if (isInteractive() && !options.json) {
        chosen = await pickRestarts(plans);
    } else {
        // The plan alone: nothing quits until the person confirms.
        if (options.json) {
            out.result({ plans, reports: [] });
        } else {
            out.println("");
            out.println(
                `Nothing was restarted. To restart the ready sessions: ${suggestCommand("tools cmux", { add: ["--confirm"] })}`
            );
            out.println("A session with a warning also needs its id in --only-sessions, or --force for all of them.");
        }

        await out.flush();
        return;
    }

    const reports: RestartReport[] = [];
    let notStarted: RestartPlan[] = [];

    // One after another: each restart types into a tab and waits for it, and a failure should not hide in a crowd.
    for (const [index, plan] of chosen.entries()) {
        const report = await restartSession({
            query: plan.query,
            options: {
                account: blank(options.account),
                message: blank(options.then),
                // A running subagent is no process, so no plan can warn of it: naming the session accepts that it stops.
                accept: new Set(
                    named(plan) || options.force ? [...plan.warnings, "running-items" as const] : plan.warnings
                ),
                graceMs: grace * 1000,
                resumeMs: RESTART_RESUME_MS,
                // The session the person saw in the plan: a ref that names another one now is refused.
                ...(plan.sessionId && plan.surface
                    ? { expect: { sessionId: plan.sessionId, surface: plan.surface } }
                    : {}),
            },
            io,
        });
        reports.push(report);

        if (!options.json) {
            out.println(
                `${report.outcome}${report.reason ? ` (${report.reason})` : ""}  ${restartLabel(report)}  ${report.surface ?? ""}  ${restartAccounts(report)}`
            );

            for (const note of report.notes) {
                out.println(`  ${note}`);
            }
        }

        if (leftDown(report)) {
            notStarted = chosen.slice(index + 1);
            break;
        }
    }

    if (options.json) {
        out.result({ plans, reports, notStarted: notStarted.map((plan) => plan.sessionId ?? plan.query) });
    } else {
        if (notStarted.length > 0) {
            out.println("The run stopped, because a session quit and did not come back. These still run, untouched:");
        }

        for (const plan of notStarted) {
            out.println(`  ${plan.sessionId ?? plan.query}  ${restartLabel(plan)}`);
        }

        for (const plan of held) {
            out.println(
                `held (${plan.warnings.join(", ")})  ${restartLabel(plan)}: add --only-sessions ${plan.sessionId ?? plan.query}, or --force`
            );
        }

        if (chosen.length === 0) {
            out.println("Nothing was restarted.");
        }

        const cut = reports.filter(
            (report) => report.outcome === "restarted" && unfinished(report) && !report.steps.messageSent
        );

        for (const line of continueLines(
            cut,
            "These were restarted with a turn that did not finish; tell each one to go on:"
        )) {
            out.println(line);
        }
    }

    if (reports.some((report) => report.outcome !== "restarted")) {
        process.exitCode = 1;
    }

    await out.flush();
}

/** `agents send`: one message to each named session, through the guarded session input. */
async function runSessionSend(text: string, sessions: string[], options: { json?: boolean }): Promise<void> {
    const io = liveSessionRestartIO(fileSessionStore());
    const results: { session: string; sent: boolean; reason: string | null }[] = [];

    for (const query of sessions) {
        const subject = await io.adopt?.(query.trim());
        const said = subject
            ? await io.say(subject, text)
            : { sent: false as const, reason: "no live agent session matches it" };
        results.push({ session: query, sent: said.sent, reason: said.sent ? null : said.reason });

        if (!options.json) {
            out.println(`${said.sent ? "sent" : "not sent"}  ${query}${said.sent ? "" : `  (${said.reason})`}`);
        }
    }

    if (options.json) {
        out.result(results);
    }

    if (results.some((result) => !result.sent)) {
        process.exitCode = 1;
    }

    await out.flush();
}

/** `--agent`: one of SESSION_AGENT_IDS, undefined when absent, null when refused (a typo used to list nothing). */
function agentFlag(given: string | boolean | undefined, subcommand: string) {
    return pickEnumFlag({
        tool: toolCommand("cmux", "agents", subcommand),
        subcommand: ["agents", subcommand],
        flag: "--agent",
        given,
        values: SESSION_AGENT_IDS,
    });
}

async function runSessionList(options: { agent?: string; all?: boolean; json?: boolean }): Promise<void> {
    const wanted = (agent: string) => !options.agent || agent === options.agent;
    const inventory = await sessionInventory({ readScreen: false });
    const open = inventory.recorded.filter((record) => wanted(record.agent));
    const adoptable = options.all ? inventory.adoptable.filter((session) => wanted(session.agent)) : [];

    if (options.json) {
        out.result(options.all ? { recorded: open, adoptable } : open);
    } else if (open.length === 0 && adoptable.length === 0) {
        out.println(
            options.all ? "No agent sessions in cmux." : "No open sessions from agents new (--all adds the others)."
        );
    } else {
        out.println(formatSessionList({ open, adoptable }));
    }

    if (!options.json) {
        await warnUnrecordedAgentTabs();
    }

    // The writes above are asynchronous; like new and close, the command ends only after they drained.
    await out.flush();
}

/** A live agent tab the surface journal has no record of is missing from the list above. One dim line, never a failure. */
async function warnUnrecordedAgentTabs(): Promise<void> {
    try {
        const warning = journalCoverageWarning(await liveJournalCoverage());

        if (warning) {
            ui.dim(warning);
        }
    } catch (error) {
        log.debug({ error }, "the live tabs could not be compared with the surface journal");
    }
}

async function runSessionStatus(options: { agent?: string; json?: boolean }): Promise<void> {
    const inventory = await sessionInventory();
    const sessions = [...inventory.recorded, ...inventory.adoptable].filter(
        (session) => !options.agent || session.agent === options.agent
    );
    if (options.json) {
        out.result(sessions);
    } else {
        out.println(
            sessions.length === 0
                ? "No agent sessions in cmux."
                : formatTable(
                      sessions.map((session) => [
                          session.title ?? session.name,
                          session.agent,
                          session.account || "-",
                          session.state,
                          activityLabel(session.lastActivityAt),
                          session.lastMessage?.replace(/\s+/g, " ").trim() || "-",
                      ]),
                      ["Title", "Agent", "Account", "State", "Last activity", "Last message"],
                      { maxColWidth: LIST_COLUMN_WIDTH }
                  )
        );
    }
    await out.flush();
}

/** Paths and session ids are long; the shared default of 50 would cut the cwd a reader needs. */
const LIST_COLUMN_WIDTH = 120;

/** The `agents list` inventory: one table of recorded sessions, one of adoptable ones, each only when it has rows. */
export function formatSessionList(input: {
    open: readonly (Omit<ListedAgentSession, keyof SessionDetails | "sessionId"> & Partial<SessionDetails>)[];
    adoptable: readonly (Omit<ListedAgentSession, keyof SessionDetails> & Partial<SessionDetails>)[];
}): string {
    const blocks: string[] = [];

    if (input.open.length > 0) {
        blocks.push(
            formatTable(
                input.open.map((record) => [
                    record.name,
                    record.title ?? "-",
                    record.agent,
                    record.state ?? "unknown",
                    activityLabel(record.lastActivityAt),
                    record.account,
                    record.workspace,
                    record.tmuxSession ?? "-",
                    record.cwd,
                ]),
                ["Name", "Title", "Agent", "State", "Last activity", "Account", "Workspace", "Tmux", "Folder"],
                { maxColWidth: LIST_COLUMN_WIDTH }
            )
        );
    }

    if (input.adoptable.length > 0) {
        blocks.push(
            formatTable(
                input.adoptable.map((session) => [
                    session.sessionId ?? "-",
                    session.title ?? "-",
                    session.agent,
                    session.state ?? "unknown",
                    activityLabel(session.lastActivityAt),
                    session.workspace,
                    session.surface,
                    session.cwd,
                ]),
                ["Adoptable session", "Title", "Agent", "State", "Last activity", "Workspace", "Surface", "Folder"],
                { maxColWidth: LIST_COLUMN_WIDTH }
            )
        );
    }

    // formatTable pads the last column too; a list line ends at its text.
    return blocks
        .join("\n\n")
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n");
}

function addNewOptions(command: Command): Command {
    return command
        .requiredOption("--repo <name|path>", "Project name under ~/Tresors/Projects, or a directory path")
        .option(
            "--account <name>",
            "Account (required). Omit it to list every account with its 5h (where it has one) and weekly budget left"
        )
        .option("--model <id>", "Model id or alias, passed to tools <agent> run -m")
        .option("--prompt <text>", "Initial prompt. Passed after -- to tools <agent> run.")
        .option("--prompt-file <path>", "Read the prompt from a file when the workspace command runs")
        .option("--name <title>", "Session name and workspace title")
        .option("--via-tmux", "Run the agent inside a detached tmux session and attach the workspace to it")
        .option("--focus [value]", "Focus the new workspace: true or false (default: false)")
        .option(
            "--cross-messages",
            `Claude: accept messages from ${toolCommand("claude message")} without approval for this session. Without this flag or --no-cross-messages, the launch.crossSessionInbound setting decides (default accept; ${toolCommand("claude config cross-messages")})`
        )
        .option(
            "--no-cross-messages",
            "Claude: omit the launcher accept setting; Claude Code’s own settings decide whether messages are accepted"
        )
        .option("--json", "Print name, agent, account, workspace, surface, window, tmuxSession, cwd, command as JSON");
}

function addCloseOptions(command: Command): Command {
    return command
        .option("--force", "Close a workspace with no agent session, a running turn, or an agent that did not quit")
        .option("--kill-tmux", "Also kill the tmux session of a --via-tmux session")
        .option("--grace <seconds>", "How long to wait for the agent to quit", "10")
        .option("--dry-run", "Print the plan and the checks, close nothing")
        .option("--json", "Print the report as JSON");
}

async function guarded(run: () => Promise<void>): Promise<void> {
    try {
        await run();
    } catch (error) {
        out.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}

/** `tools cmux agents new|list|close`: agent sessions in cmux workspaces. */
export function registerAgentsCommand(program: Command): void {
    const agents = program
        .command("agents")
        .description("Start, list, restart, message and close Claude, Grok or Codex sessions in cmux workspaces");

    addNewOptions(
        agents
            .command("new [agent]")
            .description(`Start ${SESSION_AGENT_IDS.join(", ")} in a background workspace of the focused window`)
    ).action(async (name: string | undefined, options: SessionNewFlags) => {
        const agent = await pickEnumFlag({
            tool: toolCommand("cmux", "agents", "new"),
            subcommand: ["agents", "new"],
            flag: "<agent>",
            given: name ?? true,
            values: SESSION_AGENT_IDS,
        });
        if (!agent) {
            return;
        }

        await guarded(() => runSessionNew(agent, options));
    });

    agents
        .command("list")
        .description("Sessions agents new opened that are not closed yet; --all adds every other agent session in cmux")
        .option("--agent [id]", `Only this agent: ${SESSION_AGENT_IDS.join(", ")}`)
        .option("--all", "Also list agent sessions agents new did not open (close can adopt them)")
        .option("--json", "Print the records as JSON")
        .action(async (options: { agent?: string | boolean; all?: boolean; json?: boolean }) => {
            const agent = await agentFlag(options.agent, "list");
            if (agent === null) {
                return;
            }

            await guarded(() => runSessionList({ ...options, agent }));
        });

    agents
        .command("status")
        .description(
            "One table of agent titles, the accounts they run on now, current states, last activity and last assistant messages"
        )
        .option("--agent [id]", `Only this agent: ${SESSION_AGENT_IDS.join(", ")}`)
        .option("--json", "Print the enriched sessions as JSON")
        .action(async (options: { agent?: string | boolean; json?: boolean }) => {
            const agent = await agentFlag(options.agent, "status");
            if (agent === null) {
                return;
            }

            await guarded(() => runSessionStatus({ ...options, agent }));
        });

    addCloseOptions(
        agents
            .command("close <session>")
            .description(
                "Quit the agent, then close its workspace (agents new) or only its surface (an adopted session: a session id, surface or workspace ref)"
            )
    ).action(async (query: string, options: CloseFlags) => {
        await guarded(() => runSessionClose(query, options));
    });

    agents
        .command("restart [sessions...]")
        .description(
            "Show what a restart of each session would do and cost, and restart nothing; --confirm (or the picker in a terminal) quits the agent and resumes the same session in the same tab, on --account when given. The model of its last turn is kept"
        )
        .option("--account <name>", "The account to resume on (default: the account the session runs on now)")
        .option("--from-account <name>", "Every agent session in another tab that runs on this account now")
        .option(
            "--only-sessions <sessions...>",
            "Of the selected sessions, only these (ids, titles or surfaces; commas or spaces). Naming one accepts its warnings"
        )
        .option("--exclude-sessions <sessions...>", "Of the selected sessions, not these")
        .option("--confirm", "Restart the ready sessions, and a session with a warning only when it is named")
        .option(
            "--force",
            "With --confirm: also restart every session with a warning (a draft, an unfinished turn, running commands)"
        )
        .option("--then <text>", "A message to send to each session once it runs again, such as continue")
        .option("--grace <seconds>", "How long to wait for the agent to quit", "10")
        .option("--json", "Print the plans and the reports as JSON; never asks")
        .action(async (queries: string[], options: RestartFlags) => {
            await guarded(() => runSessionRestart(queries, options));
        });

    agents
        .command("send <text> <sessions...>")
        .description(
            "Send one message to each named agent session (a session id, surface or workspace ref), such as continue"
        )
        .option("--json", "Print the results as JSON")
        .action(async (text: string, sessions: string[], options: { json?: boolean }) => {
            await guarded(() => runSessionSend(text, sessions, options));
        });
}
