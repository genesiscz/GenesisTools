import { harnessDriver } from "@genesiscz/utils/ai/providers/harness-index";
import { surfaceGuardRefusal } from "@genesiscz/utils/cmux/surface-input";
import { errorMessage } from "@genesiscz/utils/error-message";
import { shellQuote } from "@genesiscz/utils/shell/quote";
import {
    type AdoptedSession,
    type CloseReason,
    type CloseReport,
    closeSession,
    type SessionCloseIO,
} from "./session-close";
import type { ShellAfterQuit } from "./tab-process";

export type RestartReason =
    | CloseReason
    | "no-account"
    | "draft-present"
    | "dialog-open"
    | "not-accepted"
    | "quit-failed"
    | "tab-busy"
    | "not-resumed"
    | "no-shell"
    | "session-changed"
    | "prompt-unread";

/** What a person must accept before a session is restarted: each one costs something the plan names. */
export type RestartWarning = "prompt-drafted" | "prompt-unread" | "turn-unfinished" | "running-items";

/** The agent's prompt as the tab shows it: its text ("" when empty), or why it could not be read. */
export type PromptRead =
    /** `pasteMark`: the prompt shows a mark for a long pasted text, not the text. */
    { kind: "read"; text: string; pasteMark?: boolean } | { kind: "unread"; reason: string };

/** A command the agent still runs in the background (a tool shell): a quit ends it. */
export interface RunningItem {
    pid: number;
    command: string;
    /** Epoch ms it started; null when the process table does not say. */
    startedAt: number | null;
}

/** One session as a restart would find it: the checks, with nothing changed. */
export interface RestartPlan {
    query: string;
    session: string;
    /** The tab's title: the name a person knows the session by. */
    title: string | null;
    agent: string | null;
    sessionId: string | null;
    surface: string | null;
    /** The account the session runs on, and the one it would resume on. */
    fromAccount: string | null;
    account: string | null;
    /** The shell line that resumes the session in its tab. */
    command: string | null;
    turnState: string | null;
    /** What its newest turn ended with instead of its work (a usage limit), else null: it needs a `continue` after. */
    turnError: string | null;
    /** The text in the agent's prompt that was not sent, as the tab shows it. */
    draft: string | null;
    running: RunningItem[];
    warnings: RestartWarning[];
    /** `ready`: nothing is lost. `needs-ok`: a warning to accept first. `refused`: it cannot be restarted. */
    verdict: "ready" | "needs-ok" | "refused";
    reason: RestartReason | null;
    notes: string[];
}

export interface RestartSteps {
    /** The prompt's draft was taken out before the quit, and typed back (not sent) after the resume. */
    draftCleared: boolean;
    exitSent: boolean;
    agentExited: boolean;
    /** The agent's launcher asked a question after the agent quit, and it was declined. */
    questionDeclined: boolean;
    resumeTyped: boolean;
    resumed: boolean;
    messageSent: boolean;
    draftRestored: boolean;
}

export interface RestartReport extends Omit<RestartPlan, "verdict"> {
    steps: RestartSteps;
    outcome: "restarted" | "refused" | "partial";
}

export interface RestartOptions {
    /** The account to resume on; absent, the account the session runs on now. */
    account?: string;
    /** A message for the session once it runs again (`continue`). */
    message?: string;
    /** The warnings the person accepted for this session. One that shows up later refuses the restart. */
    accept: ReadonlySet<RestartWarning>;
    /** How long the agent may take to quit. */
    graceMs: number;
    /** How long the resumed agent may take to show up in the tab. */
    resumeMs: number;
    /** The session and tab the person confirmed: a query that now names another one refuses the restart. */
    expect?: { sessionId: string; surface: string };
}

/**
 * What a restart needs beyond a close: the tab stays, so it is read, typed into and checked. Inside tmux that is the
 * agent's own pane, never the pane the tab shows now.
 */
export interface RestartIO extends SessionCloseIO {
    /** The configured account of this agent that `requested` names (its id, its name, or a unique part); throws when none or several do. */
    accountNamed(agent: AdoptedSession["agent"], requested: string): Promise<string>;
    /** The account the agent in this tab runs as now, from its own process; null when no agent runs there or it has none. */
    liveAccount(subject: AdoptedSession): Promise<string | null>;
    /** The tab's title. */
    sessionTitle(subject: AdoptedSession): Promise<string | null>;
    /** The agent's prompt as the tab shows it; unread when the screen cannot be read, shows no prompt, or the agent's prompt is not known. */
    readPrompt(subject: AdoptedSession): Promise<PromptRead>;
    /** Whether a draft of this agent can be taken out of its prompt and typed back after the restart. */
    keepsDraft(agent: AdoptedSession["agent"]): boolean;
    /** Empties the agent's prompt without sending it. */
    clearDraft(subject: AdoptedSession): Promise<void>;
    /** Types text into the agent's prompt and does not send it. */
    typeDraft(subject: AdoptedSession, text: string): Promise<void>;
    /** The commands the agent still runs in the background. */
    runningItems(subject: AdoptedSession): Promise<RunningItem[]>;
    /**
     * Whether a shell stays in the agent's terminal (its tab, or its tmux pane) once the agent quits, read off the
     * processes above the agent; null when it cannot be told. Without one the terminal closes with the agent.
     */
    shellAfterQuit(subject: AdoptedSession): Promise<ShellAfterQuit | null>;
    /**
     * The key that declines a question the agent's launcher shows in the tab after the agent quit (`tools claude run`
     * asks to switch accounts when the account is low), or null when it shows none.
     */
    launcherQuestion(subject: AdoptedSession): Promise<string | null>;
    /**
     * The question the agent asks on its exit command while it still runs background work: the key that ends the work
     * and exits, the key that keeps the session, and what would stop; null when the tab shows none.
     */
    exitQuestion(subject: AdoptedSession): Promise<{ accept: string; decline: string; items: string[] } | null>;
    pressKey(subject: AdoptedSession, key: string): Promise<void>;
    /** Whether a shell owns the terminal again: it is the only process there, waiting at its prompt. */
    shellReady(subject: AdoptedSession): Promise<boolean>;
    /** The pid of the agent process on the tab's terminal now; null when none runs there. */
    agentPid(subject: AdoptedSession): Promise<number | null>;
    /** The session id of the agent that runs in the tab now, from its command line (lower-cased); null when none is told. */
    runningSession(subject: AdoptedSession): Promise<string | null>;
    /** Types a line at the tab's shell prompt and runs it once the prompt shows it; throws when it never does. */
    typeLine(subject: AdoptedSession, line: string): Promise<void>;
    /**
     * Notes the quit as planned, so a launcher that knows the note asks nothing when the agent quits. The returned
     * function takes back this note only (a newer one stays), for a quit that was never sent.
     */
    notePlannedQuit(subject: AdoptedSession): () => void;
    /** Sends a message to the running session. */
    say(subject: AdoptedSession, text: string): Promise<{ sent: true } | { sent: false; reason: string }>;
}

const POLL_MS = 500;
/** How long the tab may take to return to its shell after the agent quit: the launcher's own work, and its question. */
const TAB_FREE_MS = 30_000;
/** How long the resumed session may take to draw its prompt and accept input: its hooks and its first drawing. */
const PROMPT_MS = 45_000;
/** How many reads in a row must agree before the prompt counts as drawn, or as emptied by the submitted message. */
const STEADY_READS = 2;

/** How much of a long message must match: the prompt may show only its first lines. */
const SURE_CHARS = 40;

/** Whether the prompt still holds the message, and not a text of the person or a suggestion. */
function holdsMessage(prompt: Extract<PromptRead, { kind: "read" }>, message: string): boolean {
    // The terminal wraps a long line, so white space does not count.
    const [text, sent] = [prompt.text, message].map((value) => value.replace(/\s+/g, ""));
    return prompt.pasteMark === true || text === sent || (text.length >= SURE_CHARS && sent.startsWith(text));
}

/** The shell line that resumes a session in its folder, on an account, through the harness's own resume recipe. */
export function resumeLine(subject: Pick<AdoptedSession, "agent" | "sessionId" | "cwd">, account: string): string {
    const argv = harnessDriver(subject.agent).parts.launch.resumeArgv(subject.sessionId, { account });

    return `cd -- ${shellQuote(subject.cwd)} && ${argv.map(shellQuote).join(" ")}`;
}

/**
 * Looks at one session and changes nothing: where it runs and on which account, the command that would resume it,
 * and what a restart would cost (a draft in its prompt, a turn that has not ended, commands it still runs).
 */
export async function inspectRestart({
    query,
    options,
    io,
}: {
    query: string;
    options: Pick<RestartOptions, "account">;
    io: RestartIO;
}): Promise<{ plan: RestartPlan; subject: AdoptedSession | null }> {
    const subject = io.adopt ? await io.adopt(query.trim()) : null;
    const plan: RestartPlan = {
        query: query.trim(),
        session: subject?.name ?? query.trim(),
        title: null,
        agent: subject?.agent ?? null,
        sessionId: subject?.sessionId ?? null,
        surface: subject?.surface ?? null,
        fromAccount: null,
        account: null,
        command: null,
        turnState: null,
        turnError: null,
        draft: null,
        running: [],
        warnings: [],
        verdict: "refused",
        reason: null,
        notes: [],
    };
    const refuse = (reason: RestartReason, note: string) => {
        plan.verdict = "refused";
        plan.reason = reason;
        plan.notes.push(note);
        return { plan, subject };
    };

    if (!subject) {
        return refuse(
            "not-found",
            `no live agent session matches "${plan.query}" (a session id, a surface, or a workspace with one agent; never the tab this command runs in)`
        );
    }

    plan.title = await io.sessionTitle(subject);

    plan.fromAccount = await io.liveAccount(subject);

    // Before anything quits: a resume on an account that does not exist would leave the tab at an error.
    if (options.account) {
        try {
            plan.account = await io.accountNamed(subject.agent, options.account);
        } catch (error) {
            return refuse("no-account", errorMessage(error));
        }
    } else {
        plan.account = plan.fromAccount;
    }

    if (!plan.account) {
        return refuse(
            "no-account",
            `the ${subject.agent} in ${subject.surface} runs on no named account; name the one to resume on with --account`
        );
    }

    plan.command = resumeLine(subject, plan.account);

    // The resume command is typed into the shell the agent returns to. An agent that is its terminal's own command
    // (`tmux new 'tools claude run'`, `exec claude`) leaves none: the terminal closes when it quits.
    const shell = await io.shellAfterQuit(subject);
    const terminal = subject.tmuxSession ? `tmux pane ${subject.tmuxPane ?? subject.tmuxSession}` : subject.surface;

    if (shell === null) {
        plan.notes.push(
            `whether a shell stays in ${terminal} after the ${subject.agent} quits could not be read from its processes`
        );
    } else if (!shell.stays) {
        return refuse(
            "no-shell",
            `no shell stays in ${terminal} after the ${subject.agent} quits: it runs as the terminal's own command (${shell.root}), so ${terminal} closes with it and the resume command has nowhere to go. Quit it yourself, then run this in a shell: ${plan.command}`
        );
    }

    const turn = await io.turnState(subject);
    plan.turnState = turn ? (turn.kind === "read" ? turn.state : "UNREADABLE") : null;
    plan.turnError = turn?.kind === "read" ? turn.error : null;

    // STALLED is an unfinished turn that wrote nothing for a while: a long tool call looks the same.
    if (
        turn?.kind === "unreadable" ||
        (turn?.kind === "read" && (turn.state === "RUNNING" || turn.state === "STALLED"))
    ) {
        plan.warnings.push("turn-unfinished");
        plan.notes.push(
            turn.kind === "unreadable"
                ? `its turn state could not be read (${turn.detail}), so a running turn cannot be ruled out`
                : `its turn has not ended (${turn.state}); a restart cuts it, and the session needs a "continue" after`
        );
    }

    if (plan.turnError !== null) {
        plan.notes.push(
            `its last turn ended with an error (${plan.turnError}), so its work is not done; after the restart it needs a "continue"`
        );
    }

    const prompt = await io.readPrompt(subject);

    if (prompt.kind === "unread") {
        // An unread prompt is no empty prompt: the quit keys could send or drop a draft nobody saw. No acceptance
        // (--confirm, --force) overrides it where a draft could exist and nothing else stops the keys: a prompt
        // that can be read but was not, and a tmux pane, whose send-keys has no draft guard.
        if (io.keepsDraft(subject.agent) || subject.tmuxSession) {
            return refuse(
                "prompt-unread",
                `its prompt could not be read (${prompt.reason}), so an unsent draft cannot be ruled out; nothing was quit. Look at the tab, then resume it yourself: ${plan.command}`
            );
        }

        plan.warnings.push("prompt-unread");
        plan.notes.push(
            `its prompt could not be read (${prompt.reason}), so an unsent draft cannot be ruled out; cmux refuses the exit command over a typed draft`
        );
    } else if (prompt.text.trim() !== "") {
        // Leading spaces are part of the draft (an indented line of code): only the end is trimmed.
        plan.draft = prompt.text.trimEnd();

        if (!io.keepsDraft(subject.agent)) {
            return refuse(
                "draft-present",
                `its prompt holds a draft, and a ${subject.agent} draft cannot be taken out and typed back`
            );
        }

        plan.warnings.push("prompt-drafted");
        plan.notes.push(
            "its prompt holds a draft; a restart takes it out and types it back, not sent, after the resume"
        );
    }

    plan.running = await io.runningItems(subject);

    if (plan.running.length > 0) {
        plan.warnings.push("running-items");
        plan.notes.push(
            `it still runs ${plan.running.length} background ${plan.running.length === 1 ? "command" : "commands"}; a restart ends ${plan.running.length === 1 ? "it" : "them"}`
        );
    }

    plan.verdict = plan.warnings.length > 0 ? "needs-ok" : "ready";
    return { plan, subject };
}

/**
 * The sessions a `--confirm` run restarts without asking: every ready one, and one with warnings only when the person
 * named it (`named`) or accepted every warning (`force`).
 */
export function confirmedPlans(
    plans: readonly RestartPlan[],
    options: { force?: boolean; named: (plan: RestartPlan) => boolean }
): { chosen: RestartPlan[]; held: RestartPlan[] } {
    const able = plans.filter((plan) => plan.verdict !== "refused");
    const chosen = able.filter((plan) => plan.verdict === "ready" || options.force === true || options.named(plan));

    return { chosen, held: able.filter((plan) => !chosen.includes(plan)) };
}

/** Whether a word of `--only-sessions` or `--exclude-sessions` names this session: its id or a start of it, its title, or its surface. */
export function namesSession(
    word: string,
    plan: Pick<RestartPlan, "sessionId" | "title" | "surface" | "query">
): boolean {
    const wanted = word.trim().toLowerCase();

    if (wanted === "") {
        return false;
    }

    return (
        plan.sessionId?.toLowerCase().startsWith(wanted) === true ||
        plan.title?.toLowerCase() === wanted ||
        plan.surface?.toLowerCase() === wanted ||
        plan.query.toLowerCase() === wanted
    );
}

/**
 * Restart an agent session in its own tab: look at it again, quit the agent with the guards of a close
 * (`closeSession` with `keepOpen`), wait for the tab's shell, type the harness's resume command for the wanted
 * account there, and check that the restarted session runs again on that account. The model is not named: the
 * agent's launcher keeps the model of the session's last turn. A warning the person did not accept refuses the
 * restart, also one that showed up since the plan, and so does a query that now names another session or tab than
 * the confirmed one. A draft is taken out of the prompt first and typed back, not sent, into the resumed session's
 * empty prompt; every outcome that does not type it back carries its text. Nothing is typed while the tab is not back
 * at its shell.
 */
export async function restartSession({
    query,
    options,
    io,
}: {
    query: string;
    options: RestartOptions;
    io: RestartIO;
}): Promise<RestartReport> {
    const { plan, subject } = await inspectRestart({ query, options, io });
    const { verdict, ...planned } = plan;
    const report: RestartReport = {
        ...planned,
        steps: {
            draftCleared: false,
            exitSent: false,
            agentExited: false,
            questionDeclined: false,
            resumeTyped: false,
            resumed: false,
            messageSent: false,
            draftRestored: false,
        },
        outcome: "refused",
    };
    /** The draft once the clear keys went out: from then on only the report may hold it. */
    let typed: string | null = null;
    /** The agent process whose prompt the draft was taken from. */
    let agentBefore: number | null = null;
    const end = (outcome: RestartReport["outcome"], reason: RestartReason | null, note?: string): RestartReport => {
        report.outcome = outcome;
        report.reason = reason;

        if (note) {
            report.notes.push(note);
        }

        if (typed !== null && !report.steps.draftRestored) {
            report.notes.push(`the draft taken out of its prompt was not typed back; it was: ${typed}`);
        }

        return report;
    };

    if (verdict === "refused" || !subject || !plan.account || !plan.command) {
        return end("refused", plan.reason);
    }

    const expected = options.expect;

    if (expected && (plan.sessionId !== expected.sessionId || plan.surface !== expected.surface)) {
        return end(
            "refused",
            "session-changed",
            `not restarted: "${plan.query}" now names ${plan.sessionId ?? "no session"} in ${plan.surface ?? "no tab"}, not the confirmed ${expected.sessionId} in ${expected.surface}; look at a new plan`
        );
    }

    const unaccepted = plan.warnings.filter((warning) => !options.accept.has(warning));

    if (unaccepted.length > 0) {
        return end(
            "refused",
            "not-accepted",
            `not restarted: ${unaccepted.join(", ")} was not accepted for this session`
        );
    }

    const account = plan.account;
    const line = plan.command;

    if (plan.draft !== null) {
        const draft = plan.draft;
        typed = draft;
        agentBefore = await io.agentPid(subject);

        try {
            await io.clearDraft(subject);
        } catch (error) {
            return end(
                "refused",
                "prompt-unread",
                `the clear keys could not be sent (${errorMessage(error)}), so the draft may still be in its prompt, or partly erased; nothing was quit`
            );
        }

        const left = await io.readPrompt(subject);

        if (left.kind === "unread") {
            return end(
                "refused",
                "prompt-unread",
                `its prompt could not be read after the clear keys (${left.reason}), so it is not known whether the draft left it; nothing was quit`
            );
        }

        const stayed = left.text.trimEnd();

        if (stayed.trim() === "") {
            report.steps.draftCleared = true;
        } else if (stayed === draft) {
            // The clear keys empty typed text (harness-prompt.ts), so text they left untouched is a suggestion the
            // agent shows in its prompt: nothing to take out or type back. cmux's own guard still refuses the exit
            // command over a typed draft, and the text stays in the report.
            report.notes.push(
                `the text in its prompt stayed after the clear keys, so it is a suggestion, not a draft: ${draft}`
            );
            report.draft = null;
            typed = null;
        } else {
            return end(
                "refused",
                "prompt-unread",
                `its prompt holds other text after the clear keys (${stayed}), so the draft cannot be told from a suggestion; nothing was quit`
            );
        }
    }

    /** The draft goes back only into the session's prompt read empty, so it never lands in another program's input. */
    const giveDraftBack = async (): Promise<void> => {
        if (typed === null || report.steps.draftRestored) {
            return;
        }

        const promptBy = io.now() + PROMPT_MS;
        let prompt = await io.readPrompt(subject);

        while (!(prompt.kind === "read" && prompt.text.trim() === "") && io.now() < promptBy) {
            await io.sleep(POLL_MS * 2);
            prompt = await io.readPrompt(subject);
        }

        if (prompt.kind === "unread") {
            report.notes.push(`its prompt could not be read (${prompt.reason}), so the draft was not typed back`);
            return;
        }

        if (prompt.text.trim() !== "") {
            report.notes.push("its prompt was not empty, so the draft was not typed back");
            return;
        }

        // Another session can take the tab while the prompt is awaited. The process the draft came from still holds
        // its session, whatever its command line says (nothing for a plain start, a stale id after /clear). A new
        // process has to name the session.
        const samePid = agentBefore !== null && (await io.agentPid(subject)) === agentBefore;
        const running = samePid ? null : await io.runningSession(subject);

        if (!samePid && running !== subject.sessionId.toLowerCase()) {
            report.notes.push(
                running === null
                    ? "the session in the tab could not be told, so the draft was not typed back"
                    : `${subject.surface} runs session ${running}, so the draft was not typed back`
            );
            return;
        }

        try {
            await io.typeDraft(subject, typed);
            report.steps.draftRestored = true;
        } catch (error) {
            report.notes.push(`the draft could not be typed back (${errorMessage(error)})`);
        }
    };

    /** The resumed agent drew its prompt. An agent whose prompt cannot be read is taken at its word. */
    const promptDrawn = async (): Promise<boolean> => {
        if (!io.keepsDraft(subject.agent)) {
            return true;
        }

        const drawnBy = io.now() + PROMPT_MS;

        for (let steady = 0; io.now() < drawnBy; await io.sleep(POLL_MS)) {
            steady = (await io.readPrompt(subject)).kind === "read" ? steady + 1 : 0;

            if (steady >= STEADY_READS) {
                return true;
            }
        }

        return false;
    };

    /**
     * The message left the prompt. While the prompt still holds it, the submit key was lost and is pressed again; any
     * other text there is the person's and gets no key. A dialog over the prompt says the message was taken.
     */
    const messageLeftPrompt = async (message: string): Promise<boolean> => {
        if (!io.keepsDraft(subject.agent)) {
            return true;
        }

        const leftBy = io.now() + PROMPT_MS;

        for (let gone = 0; io.now() < leftBy; ) {
            await io.sleep(POLL_MS);
            const prompt = await io.readPrompt(subject);

            if (prompt.kind === "read" && holdsMessage(prompt, message)) {
                gone = 0;
                await io.pressKey(subject, "enter");
                continue;
            }

            gone += 1;

            if (gone > STEADY_READS) {
                return true;
            }
        }

        return false;
    };

    const cancelNote = io.notePlannedQuit(subject);
    /** What the agent said would stop, once its exit question was answered with "stay" because nobody accepted that. */
    const exit: { stayed: string[] | null } = { stayed: null };

    // The agent holds its exit while background work runs, a subagent too, which no process shows in the plan.
    const answerExitQuestion = async (): Promise<void> => {
        const question = exit.stayed === null ? await io.exitQuestion(subject) : null;

        if (!question) {
            return;
        }

        if (!options.accept.has("running-items")) {
            exit.stayed = question.items;
            await io.pressKey(subject, question.decline);
            return;
        }

        await io.pressKey(subject, question.accept);
        const note = `its background work ended with the restart: ${question.items.join("; ") || "not named"}`;

        if (!report.notes.includes(note)) {
            report.notes.push(note);
        }
    };

    const keptOpen = async (items: string[]): Promise<RestartReport> => {
        cancelNote();
        await giveDraftBack();
        return end(
            "refused",
            "not-accepted",
            `not restarted: it still runs background work (${items.join("; ") || "not named"}), and the session stays open. Name it in --only-sessions, or pass --force, to end that work`
        );
    };

    let quit: CloseReport;

    try {
        quit = await closeSession(
            subject.sessionId,
            {
                allowUnfinishedTurn: options.accept.has("turn-unfinished"),
                graceMs: options.graceMs,
                keepOpen: true,
                whileQuitting: answerExitQuestion,
            },
            io
        );
    } catch (error) {
        const detail = errorMessage(error);
        // cmux names its own guard: the tab holds a draft someone is typing, or a dialog. Then nothing was sent.
        const guard = surfaceGuardRefusal(detail);

        if (guard) {
            cancelNote();
            await giveDraftBack();
            return end("refused", guard, `the exit command was not sent to ${subject.surface}: ${detail}`);
        }

        return end(
            "partial",
            "quit-failed",
            `the quit of ${subject.surface} failed (${detail}); look at the tab. To resume there: ${line}`
        );
    }

    report.turnState = quit.turnState ?? report.turnState;
    report.steps.exitSent = quit.steps.exitSent;
    report.steps.agentExited = quit.steps.agentExited;

    if (quit.outcome === "refused") {
        // No exit went out: a quit the person makes later is their own, and the launcher should ask as usual.
        if (!quit.steps.exitSent) {
            cancelNote();
        }

        report.notes.push(...quit.notes);
        await giveDraftBack();
        return end("refused", quit.reason);
    }

    // The agent's launcher may hold the tab after the agent quit: it finishes its own work, and `tools claude run`
    // asks to switch accounts on a low one. A launcher started before the planned-quit note existed still asks, so the
    // question is declined here. The resume command is typed only once a shell owns the terminal again.
    const freeBy = io.now() + TAB_FREE_MS;

    while ((await io.agentRunning(subject)) || !(await io.shellReady(subject))) {
        await answerExitQuestion();

        if (exit.stayed !== null) {
            return keptOpen(exit.stayed);
        }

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
        return end(
            "partial",
            "not-resumed",
            `the agent quit, but the resume command could not be typed into ${subject.surface} (${errorMessage(error)}). Run there: ${line}`
        );
    }

    report.steps.resumeTyped = true;

    const resumeBy = io.now() + options.resumeMs;
    const wanted = subject.sessionId.toLowerCase();
    let live: string | null = null;
    let other: string | null = null;

    // The agent in the tab must be the restarted session: another session on the same account is not it.
    while (io.now() < resumeBy) {
        await io.sleep(POLL_MS * 2);
        const running = (await io.agentRunning(subject)) ? await io.runningSession(subject) : null;
        other = running !== null && running !== wanted ? running : null;
        live = running === wanted ? await io.liveAccount(subject) : null;

        if (live !== null) {
            break;
        }
    }

    if (live !== account) {
        return end(
            "partial",
            "not-resumed",
            live !== null
                ? `${subject.surface} runs ${subject.agent} on ${live}, not ${account}`
                : other !== null
                  ? `${subject.surface} runs ${subject.agent} session ${other}, not ${subject.sessionId}: look at the tab`
                  : `typed the resume command into ${subject.surface}, but session ${subject.sessionId} does not run there after ${Math.round(options.resumeMs / 1000)} s: look at the tab`
        );
    }

    report.steps.resumed = true;

    if (options.message) {
        // A text pasted before the agent reads keys lands in its prompt, but the submit key is lost with no error.
        const drawn = await promptDrawn();

        if (!drawn) {
            return end(
                "partial",
                null,
                `the session runs again, but the message was not sent: ${subject.surface} showed no prompt within ${PROMPT_MS / 1000} s`
            );
        }

        const sayBy = io.now() + PROMPT_MS;
        let said = await io.say(subject, options.message);

        // The session takes input once its start hooks ran and its prompt drew: a refusal before that is retried.
        while (!said.sent && io.now() < sayBy) {
            await io.sleep(POLL_MS * 4);
            said = await io.say(subject, options.message);
        }

        report.steps.messageSent = said.sent && (await messageLeftPrompt(options.message));

        if (!said.sent) {
            await giveDraftBack();
            return end("partial", null, `the session runs again, but the message was not sent: ${said.reason}`);
        }

        if (!report.steps.messageSent) {
            return end(
                "partial",
                null,
                `the session runs again, but the message still stands in its prompt, not sent: press Enter in ${subject.surface}`
            );
        }
    }

    await giveDraftBack();

    if (typed !== null && !report.steps.draftRestored) {
        return end("partial", null);
    }

    return end("restarted", null);
}

/**
 * Whether a restart left its session down: the agent quit and did not come back. What stopped it can stop the next
 * session of the run too, and that one still works, so a run ends here.
 */
export function leftDown(report: Pick<RestartReport, "steps">): boolean {
    return report.steps.agentExited && !report.steps.resumed;
}

/** The plans of each session and tab: two words can name the same one (its id and its surface). */
function plansBySession(plans: readonly RestartPlan[]): RestartPlan[][] {
    const groups = new Map<string, RestartPlan[]>();

    for (const [index, plan] of plans.entries()) {
        const key =
            plan.sessionId === null || plan.surface === null
                ? `#${index}`
                : `${plan.sessionId.toLowerCase()} ${plan.surface}`;
        groups.set(key, [...(groups.get(key) ?? []), plan]);
    }

    return [...groups.values()];
}

/** One plan per session and tab, so it restarts once. */
export function distinctPlans(plans: readonly RestartPlan[]): RestartPlan[] {
    return plansBySession(plans).flatMap((group) => group.slice(0, 1));
}

/**
 * The plans of a run, one per session, after `--only-sessions` and `--exclude-sessions`, and whether the person named
 * each one (its warnings are then accepted with `--confirm`). A word names a session through any of the words that
 * resolved to it: an exclusion by `workspace:9` holds also when the session's id was given too.
 */
export function selectRestartPlans({
    plans,
    queries,
    only,
    exclude,
}: {
    plans: readonly RestartPlan[];
    queries: readonly string[];
    only: readonly string[];
    exclude: readonly string[];
}): { plans: RestartPlan[]; named: (plan: RestartPlan) => boolean } {
    const groups = plansBySession(plans);
    const inGroup = (word: string, group: readonly RestartPlan[]) => group.some((plan) => namesSession(word, plan));
    const chosen = groups.filter(
        (group) =>
            (only.length === 0 || only.some((word) => inGroup(word, group))) &&
            !exclude.some((word) => inGroup(word, group))
    );
    const groupOf = new Map(chosen.flatMap((group) => group.slice(0, 1).map((plan) => [plan, group] as const)));

    return {
        plans: [...groupOf.keys()],
        named: (plan) => [...queries, ...only].some((word) => inGroup(word, groupOf.get(plan) ?? [plan])),
    };
}
