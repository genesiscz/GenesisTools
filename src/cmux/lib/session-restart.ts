import { harnessDriver } from "@genesiscz/utils/ai/providers/harness-index";
import { surfaceGuardRefusal } from "@genesiscz/utils/cmux/surface-input";
import { shellQuote } from "@genesiscz/utils/shell/quote";
import {
    type AdoptedSession,
    type CloseReason,
    type CloseReport,
    closeSession,
    type SessionCloseIO,
} from "./session-close";

export type RestartReason =
    | CloseReason
    | "tmux"
    | "no-account"
    | "draft-present"
    | "dialog-open"
    | "quit-failed"
    | "tab-busy"
    | "not-resumed";

export interface RestartSteps {
    exitSent: boolean;
    agentExited: boolean;
    /** The agent's launcher asked a question after the agent quit, and it was declined. */
    questionDeclined: boolean;
    resumeTyped: boolean;
    resumed: boolean;
    messageSent: boolean;
}

export interface RestartReport {
    session: string;
    agent: string | null;
    sessionId: string | null;
    surface: string | null;
    /** The account the session ran on, and the one it was resumed on. */
    fromAccount: string | null;
    account: string | null;
    /** The shell line that resumes the session: typed into the tab, or what a refusal leaves for the person to run. */
    command: string | null;
    turnState: string | null;
    dryRun: boolean;
    steps: RestartSteps;
    outcome: "restarted" | "refused" | "partial" | "planned";
    reason: RestartReason | null;
    notes: string[];
}

export interface RestartOptions {
    /** The account to resume on; absent, the account the session runs on now. */
    account?: string;
    /** A message for the session once it runs again (`continue`). */
    message?: string;
    force?: boolean;
    dryRun?: boolean;
    /** How long the agent may take to quit. */
    graceMs: number;
    /** How long the resumed agent may take to show up in the tab. */
    resumeMs: number;
}

/** What a restart needs beyond a close: the tab stays, so it is read, typed into and checked. */
export interface RestartIO extends SessionCloseIO {
    /** The configured account of this agent that `requested` names (its id, its name, or a unique part); throws when none or several do. */
    accountNamed(agent: AdoptedSession["agent"], requested: string): Promise<string>;
    /** The account the agent in this tab runs as now, from its own process; null when no agent runs there or it has none. */
    liveAccount(subject: AdoptedSession): Promise<string | null>;
    /**
     * The key that declines a question the agent's launcher shows in the tab after the agent quit (`tools claude run`
     * asks to switch accounts when the account is low), or null when it shows none.
     */
    launcherQuestion(subject: AdoptedSession): Promise<string | null>;
    pressKey(subject: AdoptedSession, key: string): Promise<void>;
    /** Types a shell line into the tab and runs it. */
    typeLine(subject: AdoptedSession, line: string): Promise<void>;
    /** Notes the quit as planned, so a launcher that knows the note asks nothing when the agent quits. */
    notePlannedQuit(subject: AdoptedSession): void;
    /** Sends a message to the running session. */
    say(subject: AdoptedSession, text: string): Promise<{ sent: true } | { sent: false; reason: string }>;
}

const POLL_MS = 500;
/** How long the tab may take to return to its shell after the agent quit: the launcher's own work, and its question. */
const TAB_FREE_MS = 30_000;
/** How long the resumed session may take to accept a message: its hooks and its first drawing. */
const MESSAGE_MS = 45_000;

/** The shell line that resumes a session in its folder, on an account, through the harness's own resume recipe. */
export function resumeLine(subject: Pick<AdoptedSession, "agent" | "sessionId" | "cwd">, account: string): string {
    const argv = harnessDriver(subject.agent).parts.launch.resumeArgv(subject.sessionId, { account });

    return `cd -- ${shellQuote(subject.cwd)} && ${argv.map(shellQuote).join(" ")}`;
}

/**
 * Restart an agent session in its own tab: quit the agent with the guards of a close (`closeSession` with
 * `keepOpen`), wait for the tab's shell, type the harness's resume command for the wanted account there, and check
 * that the agent runs again on that account. The model is not named: the agent's launcher keeps the model of the
 * session's last turn. Nothing is typed while the tab is not back at its shell.
 */
export async function restartSession(query: string, options: RestartOptions, io: RestartIO): Promise<RestartReport> {
    const subject = io.adopt ? await io.adopt(query.trim()) : null;
    const report: RestartReport = {
        session: subject?.name ?? query.trim(),
        agent: subject?.agent ?? null,
        sessionId: subject?.sessionId ?? null,
        surface: subject?.surface ?? null,
        fromAccount: null,
        account: null,
        command: null,
        turnState: null,
        dryRun: options.dryRun === true,
        steps: {
            exitSent: false,
            agentExited: false,
            questionDeclined: false,
            resumeTyped: false,
            resumed: false,
            messageSent: false,
        },
        outcome: "refused",
        reason: null,
        notes: [],
    };
    const end = (outcome: RestartReport["outcome"], reason: RestartReason | null, note?: string): RestartReport => {
        report.outcome = outcome;
        report.reason = reason;

        if (note) {
            report.notes.push(note);
        }

        return report;
    };

    if (!subject) {
        return end(
            "refused",
            "not-found",
            `no live agent session matches "${query.trim()}" (a session id, a surface, or a workspace with one agent; never the tab this command runs in)`
        );
    }

    if (subject.tmuxSession) {
        return end(
            "refused",
            "tmux",
            `${subject.surface} shows tmux session ${subject.tmuxSession}; a session inside tmux is not restarted`
        );
    }

    report.fromAccount = await io.liveAccount(subject);

    // Before anything quits: a resume on an account that does not exist would leave the tab at an error.
    if (options.account) {
        try {
            report.account = await io.accountNamed(subject.agent, options.account);
        } catch (error) {
            return end("refused", "no-account", error instanceof Error ? error.message : String(error));
        }
    } else {
        report.account = report.fromAccount;
    }

    if (!report.account) {
        return end(
            "refused",
            "no-account",
            `the ${subject.agent} in ${subject.surface} runs on no named account; name the one to resume on with --account`
        );
    }

    const account = report.account;
    const line = resumeLine(subject, account);
    report.command = line;

    if (!options.dryRun) {
        io.notePlannedQuit(subject);
    }

    let quit: CloseReport;

    try {
        quit = await closeSession(
            subject.sessionId,
            { force: options.force, dryRun: options.dryRun, graceMs: options.graceMs, keepOpen: true },
            io
        );
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        // cmux names its own guard: the tab holds a draft someone is typing, or a dialog. Then nothing was sent.
        const guard = surfaceGuardRefusal(detail);

        return guard
            ? end("refused", guard, `the exit command was not sent to ${subject.surface}: ${detail}`)
            : end(
                  "partial",
                  "quit-failed",
                  `the quit of ${subject.surface} failed (${detail}); look at the tab. To resume there: ${line}`
              );
    }

    report.turnState = quit.turnState;
    report.steps.exitSent = quit.steps.exitSent;
    report.steps.agentExited = quit.steps.agentExited;

    if (quit.outcome === "refused") {
        report.notes.push(...quit.notes);
        return end("refused", quit.reason);
    }

    if (quit.outcome === "planned") {
        report.notes.push(...quit.notes);
        return end("planned", null, `then would type into ${subject.surface}: ${line}`);
    }

    // The agent's launcher may hold the tab after the agent quit: it finishes its own work, and `tools claude run`
    // asks to switch accounts on a low one. A launcher started before the planned-quit note existed still asks, so the
    // question is declined here; the command is typed only into the shell.
    const freeBy = io.now() + TAB_FREE_MS;

    while (await io.agentRunning(subject)) {
        if (io.now() >= freeBy) {
            return end(
                "partial",
                "tab-busy",
                `${subject.surface} did not return to its shell within ${TAB_FREE_MS / 1000} s, so nothing was typed. Look at the tab, then run: ${line}`
            );
        }

        const decline = await io.launcherQuestion(subject);

        if (decline) {
            await io.pressKey(subject, decline);
            report.steps.questionDeclined = true;
        }

        await io.sleep(POLL_MS);
    }

    report.steps.agentExited = true;

    try {
        await io.typeLine(subject, line);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);

        return end(
            "partial",
            "not-resumed",
            `the agent quit, but the resume command could not be typed into ${subject.surface} (${detail}). Run there: ${line}`
        );
    }

    report.steps.resumeTyped = true;

    const resumeBy = io.now() + options.resumeMs;
    let live: string | null = null;

    while (io.now() < resumeBy) {
        await io.sleep(POLL_MS * 2);
        live = (await io.agentRunning(subject)) ? await io.liveAccount(subject) : null;

        if (live !== null) {
            break;
        }
    }

    if (live !== account) {
        return end(
            "partial",
            "not-resumed",
            live === null
                ? `typed the resume command into ${subject.surface}, but no ${subject.agent} runs there after ${Math.round(options.resumeMs / 1000)} s: look at the tab`
                : `${subject.surface} runs ${subject.agent} on ${live}, not ${account}`
        );
    }

    report.steps.resumed = true;

    if (options.message) {
        const sayBy = io.now() + MESSAGE_MS;
        let said = await io.say(subject, options.message);

        // The session takes input once its start hooks ran and its prompt drew: a refusal before that is retried.
        while (!said.sent && io.now() < sayBy) {
            await io.sleep(POLL_MS * 4);
            said = await io.say(subject, options.message);
        }

        report.steps.messageSent = said.sent;

        if (!said.sent) {
            return end("partial", null, `the session runs again, but the message was not sent: ${said.reason}`);
        }
    }

    return end("restarted", null);
}
