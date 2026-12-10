import { ACCOUNT_PROVIDER_ALIASES, isAccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import type { DecisionAnswer } from "../lib/decisions/answers";
import type { PromptReceipt } from "../lib/decisions/store";
import type { AnswerDecisionDeps, InboxAnswerResult } from "../lib/inbox/answer";
import type { DialogAnswerDeps } from "../lib/inbox/dialog-answer";
import { windowHours } from "../lib/inbox/window";
import type { AskDeps } from "../lib/pending/ask";
import type { AskAnswer } from "../lib/pending/types";
import { collect } from "./options";

// Every store and delivery module is imported in the action that needs it: `inbox --session <id> --json` runs in
// every Claude session's mods, and the eager imports of every inbox action (delivery, codex spawn, the session
// listing, the ask form) cost each call about 150 ms of CPU before it read anything (2026-10-27).

const { log } = logger.scoped("question-inbox");

interface AnswerFlags {
    expectedRevision?: string;
    session?: string;
    provider?: string;
    cwd?: string;
    decision?: string;
    option?: string;
    text?: string;
    form?: string;
    /** An inbox item from a dialog record (`provider:session:toolCallId`): press `--option`'s key in that dialog. */
    dialog?: string;
    answers?: string;
    /** `itemId=path`, repeatable: files read straight into that item's `AskAnswer.images`. */
    image?: string[];
    batch?: string;
    dryRun?: boolean;
}

/** `--expected-revision <n>`: a revision is 1 or more; anything else is refused, never read as "no check". */
function revisionFlag(value: string | undefined): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const parsed = Number.parseInt(value, 10);

    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error("--expected-revision takes a revision number, 1 or more");
    }

    return parsed;
}

function promptReceipt(raw: string | undefined): PromptReceipt | undefined {
    if (raw === undefined) {
        return undefined;
    }

    const value: unknown = SafeJSON.parse(raw, { strict: true });

    if (
        typeof value !== "object" ||
        value === null ||
        !("text" in value) ||
        typeof value.text !== "string" ||
        !("token" in value) ||
        typeof value.token !== "string" ||
        value.token.length === 0 ||
        !("ids" in value) ||
        !Array.isArray(value.ids) ||
        value.ids.length === 0 ||
        !value.ids.every((id): id is string => typeof id === "string")
    ) {
        throw new Error("--ack-prompt and --release-prompt take the promptReceipt returned by --in-session");
    }

    return { ids: value.ids, text: value.text, token: value.token };
}

function formAnswers(raw: string): AskAnswer[] {
    const parsed: unknown = SafeJSON.parse(raw, { strict: true });

    if (!Array.isArray(parsed)) {
        throw new Error('--answers takes a JSON array: [{"itemId":"q1","selectedChoices":["c1"]}]');
    }

    return parsed as AskAnswer[];
}

function singleAnswer(flags: AnswerFlags): DecisionAnswer {
    const number = Number.parseInt(flags.decision ?? "", 10);

    if (!Number.isFinite(number)) {
        throw new Error("--decision takes a number");
    }

    const expectedRevision = flags.expectedRevision === undefined ? undefined : Number(flags.expectedRevision);
    if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 1)) {
        throw new Error("--expected-revision must be a positive integer");
    }

    return {
        number,
        ...(flags.option ? { option: flags.option } : {}),
        ...(flags.text ? { text: flags.text } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    };
}

function batchAnswers(raw: string): DecisionAnswer[] {
    const parsed: unknown = SafeJSON.parse(raw, { strict: true });

    if (!Array.isArray(parsed)) {
        throw new Error('--batch takes a JSON array: [{"number":3,"option":"b","text":"note"}]');
    }

    return parsed.map((entry: unknown) => {
        if (typeof entry !== "object" || entry === null || !("number" in entry) || typeof entry.number !== "number") {
            throw new Error("every --batch entry needs a numeric number");
        }

        const option = "option" in entry && typeof entry.option === "string" ? entry.option : undefined;
        const text = "text" in entry && typeof entry.text === "string" ? entry.text : undefined;
        const revision = "expectedRevision" in entry ? entry.expectedRevision : undefined;
        if (revision !== undefined && (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1)) {
            throw new Error("expectedRevision must be a positive integer");
        }

        return {
            number: entry.number,
            ...(option ? { option } : {}),
            ...(text ? { text } : {}),
            ...(typeof revision === "number" ? { expectedRevision: revision } : {}),
        };
    });
}

/** The stores `inbox answer` writes. Tests pass a scratch decision log, a delivery spy and a scratch form store. */
export interface InboxCommandDeps {
    decisions?: () => AnswerDecisionDeps;
    forms?: AskDeps;
    dialogs?: DialogAnswerDeps;
}

async function realDecisionDeps(): Promise<AnswerDecisionDeps> {
    const [{ decisionFiles }, { waitingBlock }] = await Promise.all([
        import("../lib/decisions/read"),
        import("../lib/inbox/load"),
    ]);

    return { ...decisionFiles(), block: waitingBlock };
}

async function decisionDeps(deps: InboxCommandDeps): Promise<AnswerDecisionDeps> {
    return deps.decisions ? deps.decisions() : realDecisionDeps();
}

async function answer(flags: AnswerFlags, deps: InboxCommandDeps): Promise<InboxAnswerResult> {
    const dryRun = flags.dryRun === true;

    if (flags.form) {
        if (!flags.answers) {
            throw new Error("--form needs --answers");
        }

        const parsed = formAnswers(flags.answers);
        const { attachImageFiles } = await import("../lib/pending/form");
        const answers = flags.image?.length ? attachImageFiles(parsed, flags.image) : parsed;
        const { answerInboxForm } = await import("../lib/inbox/answer");

        return answerInboxForm({
            formId: flags.form,
            answers,
            dryRun,
            ...(deps.forms ? { askDeps: deps.forms } : {}),
        });
    }

    if (flags.dialog) {
        if (!flags.option) {
            throw new Error("--dialog needs --option <letter>: a dialog is answered by its option key, never by text");
        }

        const { answerDialogItem } = await import("../lib/inbox/dialog-answer");

        return answerDialogItem({ key: flags.dialog, option: flags.option, dryRun }, deps.dialogs ?? {});
    }

    if (!flags.session) {
        throw new Error("pass --session with --decision or --batch, or --form, or --dialog");
    }

    const { answerInboxDecisions } = await import("../lib/inbox/answer");

    return answerInboxDecisions(
        {
            session: flags.session,
            answers: flags.batch ? batchAnswers(flags.batch) : [singleAnswer(flags)],
            ...(flags.provider ? { provider: flags.provider } : {}),
            ...(flags.cwd ? { cwd: flags.cwd } : {}),
            dryRun,
        },
        await decisionDeps(deps)
    );
}

interface InboxListOptions {
    hours?: string;
    session?: string;
    json?: boolean;
    allItems?: boolean;
    since?: string;
    transcript?: string;
    transcriptProvider?: string;
}

/**
 * `inbox --session <id> --json --all-items [--since <cursor>]`. With a cursor whose inputs did not move, it answers
 * "nothing changed" without loading the stores (`lib/inbox/session-cursor.ts` says why that cannot skip a change);
 * otherwise it builds the whole answer and sends the change since the cursor, or everything for an unknown one.
 */
async function sessionInboxAnswer(options: InboxListOptions & { session: string }): Promise<Record<string, unknown>> {
    const { session, since } = options;
    const provider = options.transcriptProvider ?? "claude";

    if (!isAccountProviderAlias(provider)) {
        throw new Error(`--transcript-provider takes ${ACCOUNT_PROVIDER_ALIASES.join(", ")}; got "${provider}"`);
    }

    const cursors = await import("../lib/inbox/session-cursor");

    if (since && cursors.cursorStillHolds(session, since)) {
        return {
            sessionId: session,
            cursor: since,
            full: false,
            decisions: [],
            todos: [],
            entries: [],
            forms: [],
            removed: { decisions: [], todos: [], entries: [], forms: [] },
        };
    }

    const { loadSessionInbox } = await import("../lib/inbox/load");
    // Every input's identity is taken before it is read, so a write during this read moves it past the snapshot.
    const trace = cursors.baseTrace();
    const inbox = await loadSessionInbox(session, {
        trace,
        transcript: options.transcript ? { path: options.transcript, provider } : undefined,
    });
    const { cursor, delta } = await cursors.recordAnswer({
        session,
        answer: inbox,
        trace,
        ...(since ? { since } : {}),
    });

    return delta ? { sessionId: session, cursor, full: false, ...delta } : { ...inbox, cursor, full: true };
}

/**
 * `tools question inbox`: every session waiting on the user (a ❓ DECISION in its last reply, an
 * open decision, a pending form), grouped by session. The hub's Inbox mode reads `--json` and
 * answers through `inbox answer`.
 */
export function registerInboxCommand(program: Command, deps: InboxCommandDeps = {}): void {
    const inbox = program
        .command("inbox")
        .description("Sessions waiting for you: decisions in their last reply, open decisions, pending forms")
        .option(
            "--hours <n>",
            "Only what was asked in the last N hours, or a duration: 20m, 2h, 3d (default: the sessions of the last 72 hours, with everything still waiting)"
        )
        .option("--session <id>", "Every decision of this one session, in every state: { sessionId, decisions }")
        .option("--json", "Print { sessions, scanned, elapsedMs }")
        .option(
            "--all-items",
            "With --session --json: also its todos, its newest Q→A entries and its pending forms: { sessionId, decisions, todos, entries, forms, cursor }"
        )
        .option(
            "--since <cursor>",
            "With --session --json --all-items: only what changed since the answer that carried this cursor: { cursor, full: false, decisions, todos, entries, forms, removed, staged? }; an unknown cursor gets the whole answer (full: true)"
        )
        .option("--transcript <path>", "With --session: the session's transcript file, so it is not looked up by id")
        .option("--transcript-provider <kind>", "The provider of --transcript: claude, codex or grok", "claude")
        .action(async (options: InboxListOptions) => {
            if (options.session) {
                if (options.json && options.allItems) {
                    out.result(await sessionInboxAnswer({ ...options, session: options.session }));
                    return;
                }

                const { loadSessionDecisions } = await import("../lib/inbox/load");
                const decisions = await loadSessionDecisions(options.session);

                if (options.json) {
                    out.result({ sessionId: options.session, decisions });
                    return;
                }

                for (const item of decisions) {
                    out.println(`DECISION ${item.number} [${item.status}] ${item.title ?? item.prompt}`);
                }

                return;
            }

            // An explicit --hours is a window for the items too; without it the list is the widget's (everything
            // still waiting in the sessions of the last 72 hours).
            const itemsInWindow = options.hours !== undefined;
            const hours = windowHours(options.hours, 72);

            if (options.json) {
                const { hubServerFirst } = await import("@app/hub/server/first");
                const answered = await hubServerFirst({
                    argv: [
                        "question",
                        "inbox",
                        "--json",
                        "--hours",
                        String(hours),
                        ...(itemsInWindow ? ["--items-in-window"] : []),
                    ],
                    timeoutMs: 5_000,
                });

                if (answered && answered.exit === 0) {
                    out.print(answered.stdout);
                    return;
                }
            }

            const { loadInbox } = await import("../lib/inbox/load");
            const result = await loadInbox({ hours, itemsInWindow });

            if (options.json) {
                out.result(result);
                return;
            }

            const { createBoxTable, renderCliHeader, truncateDisplay } = await import("@genesiscz/utils/table");

            renderCliHeader("Waiting for you", `${result.sessions.length} sessions · ${result.elapsedMs} ms`);
            const table = createBoxTable(["SESSION", "PROJECT", "WAITING", "ITEMS"]);

            for (const session of result.sessions) {
                table.push([
                    truncateDisplay(session.title ?? session.sessionId ?? "(no session)", 40),
                    truncateDisplay(session.project ?? "", 20),
                    String(session.waiting),
                    truncateDisplay(
                        session.items
                            .map((item) =>
                                item.kind === "decision" ? `DECISION ${item.number}` : `${item.kind} ${item.id}`
                            )
                            .join(", "),
                        40
                    ),
                ]);
            }

            out.println(table.toString());
        });

    inbox
        .command("answer")
        .description(
            "Answer decisions (typed into their session as one message) or a pending form, and print the delivery"
        )
        .option("--session <id>", "The session that asked")
        .option("--provider <name>", "claude, codex or grok (the store's value when omitted)")
        .option("--cwd <path>", "The session's folder, kept on a decision stored from its transcript")
        .option("--decision <n>", "The decision number")
        .option("--expected-revision <number>", "Refuse an answer if the question has been revised")
        .option("--option <letters>", 'The chosen option letters, e.g. "b", or "ac" for a decision that takes a set')
        .option("--text <answer>", "A free-text answer, or a note after the option")
        .option("--form <id>", "Answer this pending form instead")
        .option(
            "--dialog <id>",
            "Answer this agent question dialog (an inbox item from a dialog record, provider:session:toolCallId) by pressing --option's key in it"
        )
        .option("--answers <json>", 'With --form: [{"itemId":"q1","selectedChoices":["c1"],"freeText":"…"}]')
        .option("--image <spec>", "With --form: attach an image file to an item, itemId=path (repeatable)", collect, [])
        .option(
            "--batch <json>",
            'Several decisions of --session sent as one message: [{"number":3,"option":"b","text":"note"}]'
        )
        .option("--dry-run", "Print the line and the route; change nothing")
        .action(async (_flags: AnswerFlags, command: Command) => {
            // `inbox` itself takes --session, so commander hands it to the parent: read both.
            const flags: AnswerFlags = command.optsWithGlobals();

            try {
                out.result(await answer(flags, deps));
            } catch (error) {
                log.debug({ error }, "inbox answer refused");
                out.result({ error: error instanceof Error ? error.message : String(error) });
                const example = flags.form
                    ? [
                          "inbox",
                          "answer",
                          "--form",
                          flags.form,
                          "--answers",
                          '[{"itemId":"q1","selectedChoices":["c1"]}]',
                      ]
                    : flags.dialog
                      ? ["inbox", "answer", "--dialog", flags.dialog, "--option", "a"]
                      : ["inbox", "answer", "--session", "ID", "--decision", "1", "--option", "a"];
                const { suggestCommand } = await import("@genesiscz/utils/cli");
                out.printlnErr(suggestCommand("tools question", { replaceCommand: example }));
                process.exitCode = 1;
            }
        });

    const storeDeps = () => decisionDeps(deps);

    // `inbox` itself owns `--session` (list mode), so these read it through the globals, like `answer`.
    inbox
        .command("draft")
        .description("Mark or clear a decision's pick and note (the pick-then-send model); sends nothing")
        .requiredOption("--decision <n>", "The decision number")
        .option("--option <letters>", 'The chosen option letters, e.g. "b" or "ac"; empty clears the pick')
        .option("--text <note>", "The unsent note; empty clears it")
        .option("--provider <name>")
        .option("--cwd <path>")
        .option("--expected-revision <n>", "Refuse when the agent re-posted the decision since this revision")
        .action(async (_flags: AnswerFlags, command: Command) => {
            const flags: AnswerFlags & { expectedRevision?: string } = command.optsWithGlobals();

            try {
                if (!flags.session) {
                    throw new Error("--session is required");
                }

                const number = Number.parseInt(flags.decision ?? "", 10);

                if (!Number.isFinite(number)) {
                    throw new Error("--decision takes a number");
                }

                const expectedRevision = revisionFlag(flags.expectedRevision);
                const { draftDecision } = await import("../lib/inbox/drafts");
                out.result(
                    await draftDecision(
                        {
                            session: flags.session,
                            number,
                            ...(flags.option !== undefined ? { option: flags.option } : {}),
                            ...(flags.text !== undefined ? { text: flags.text } : {}),
                            ...(flags.provider ? { provider: flags.provider } : {}),
                            ...(flags.cwd ? { cwd: flags.cwd } : {}),
                            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
                        },
                        await storeDeps()
                    )
                );
            } catch (error) {
                log.debug({ error }, "inbox draft refused");
                out.result({ error: error instanceof Error ? error.message : String(error) });
                process.exitCode = 1;
            }
        });

    inbox
        .command("dismiss")
        .description("Drop a decision that no longer matters, without sending anything")
        .requiredOption("--decision <n>", "The decision number")
        .option("--expected-revision <n>", "Refuse when the agent re-posted the decision since this revision")
        .action(async (_flags: AnswerFlags, command: Command) => {
            const flags: AnswerFlags & { expectedRevision?: string } = command.optsWithGlobals();

            try {
                if (!flags.session) {
                    throw new Error("--session is required");
                }

                const number = Number.parseInt(flags.decision ?? "", 10);

                if (!Number.isFinite(number)) {
                    throw new Error("--decision takes a number");
                }

                const { file, events } = await storeDeps();
                const expectedRevision = revisionFlag(flags.expectedRevision);
                const { dismissDecision } = await import("../lib/inbox/drafts");
                out.result(
                    await dismissDecision(
                        {
                            session: flags.session,
                            number,
                            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
                        },
                        { file, events }
                    )
                );
            } catch (error) {
                log.debug({ error }, "inbox dismiss refused");
                out.result({ error: error instanceof Error ? error.message : String(error) });
                process.exitCode = 1;
            }
        });

    inbox
        .command("send")
        .description("Promote a session's drafted answers and deliver them as one message (cmux, codex, or queued)")
        .option("--provider <name>")
        .option("--resume-target <label>", "The resume dialog reopened the session here: wait for its pane, then type")
        .option("--wait-live <seconds>", "Wait up to this long for the session's pane to be live before typing")
        .option("--dry-run", "Print the message and the route; change nothing")
        .option(
            "--in-session",
            "Prepare the session's own prompt; keep answers pending until --ack-prompt acknowledges submission"
        )
        .option("--ack-prompt <receipt>", "Acknowledge the exact promptReceipt after the session accepted its prompt")
        .option("--release-prompt <receipt>", "Release a prepared batch after the session rejected its prompt")
        .action(async (_flags: unknown, command: Command) => {
            const flags: AnswerFlags & {
                resumeTarget?: string;
                waitLive?: string;
                inSession?: boolean;
                ackPrompt?: string;
                releasePrompt?: string;
            } = command.optsWithGlobals();

            try {
                if (!flags.session) {
                    throw new Error("--session is required");
                }

                if (flags.ackPrompt && flags.releasePrompt) {
                    throw new Error("Use either --ack-prompt or --release-prompt");
                }

                const waitSeconds = Number.parseFloat(flags.waitLive ?? "0");
                const { sendDrafts } = await import("../lib/inbox/drafts");
                out.result(
                    await sendDrafts(
                        {
                            session: flags.session,
                            ...(flags.provider ? { provider: flags.provider } : {}),
                            ...(flags.resumeTarget ? { recordResumeTarget: flags.resumeTarget } : {}),
                            ...(Number.isFinite(waitSeconds) && waitSeconds > 0
                                ? { waitLiveMs: Math.round(waitSeconds * 1000) }
                                : {}),
                            dryRun: flags.dryRun === true,
                            ...(flags.inSession ? { inSession: true } : {}),
                            promptReceipt: promptReceipt(flags.ackPrompt ?? flags.releasePrompt),
                            ...(flags.releasePrompt ? { releasePrompt: true } : {}),
                        },
                        await storeDeps()
                    )
                );
            } catch (error) {
                log.debug({ error }, "inbox send refused");
                out.result({ error: error instanceof Error ? error.message : String(error) });
                process.exitCode = 1;
            }
        });

    inbox
        .command("target")
        .description("Where a session's answers would go right now: a live cmux pane, a codex worker, or nothing")
        .option("--provider <name>")
        .action(async (_flags: unknown, command: Command) => {
            const flags: AnswerFlags = command.optsWithGlobals();

            // The same refusal as draft, dismiss and send: an empty id used to be looked up as a session.
            if (!flags.session) {
                out.result({ error: "--session is required" });
                process.exitCode = 1;
                return;
            }

            const [{ resolveDeliveryTarget }, { loadDecisionsHookConfig }] = await Promise.all([
                import("../lib/decisions/deliver"),
                import("../lib/decisions/hook-config"),
            ]);
            const target = await resolveDeliveryTarget({
                session: flags.session,
                ...(flags.provider ? { provider: flags.provider } : {}),
            });
            // Whether "Keep queued" means anything: only the UserPromptSubmit hook delivers a queued answer.
            out.result({ ...target, queueHookOn: loadDecisionsHookConfig().injectAnswers === true });
        });
}
