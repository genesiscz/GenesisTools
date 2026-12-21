import type { SessionsFilterFlags, WatchRunFlags } from "@app/ai/lib/sessions/watch/args";
import {
    DEFAULT_WATCH_WINDOW,
    RUN_STATE_PREFIX,
    WATCH_REPLY_MODES,
    WATCH_SOURCES,
    type WatchEvent,
    type WatchOrigin,
    type WatchReplyMode,
} from "@app/ai/lib/sessions/watch/types";
import type { WatchStreamLine } from "@app/ai/lib/sessions/watch/watch";
import { ACCOUNT_PROVIDER_ALIASES } from "@genesiscz/utils/ai/providers/alias-list";
import { isInteractive, suggestEnumFlag } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { asResult } from "@genesiscz/utils/cli/result";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { parseDuration } from "@genesiscz/utils/format";
import { logger, out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { clipOneLine } from "@genesiscz/utils/string";
import type { Command } from "commander";
import pc from "picocolors";
import { pickSessionProvider, sessionProviderOption } from "./session-provider";

const log = logger.child({ component: "ai:sessions-watch" });

function withFilterFlags(command: Command): Command {
    return command
        .option(
            "--since <dur>",
            "Sessions whose newest record of any kind is this recent, or whose process runs",
            DEFAULT_WATCH_WINDOW
        )
        .option("--provider [list]", "Only these providers, comma-separated: claude, codex, grok")
        .option("--exclude-host <list>", "Leave out sessions hosted by these apps, comma-separated (t3)")
        .option("--include-host <list>", "Only these hosts, comma-separated; none = a terminal, cmux or an IDE")
        .option("--exclude-session <list>", "Leave out these session ids or prefixes (6+ characters), comma-separated")
        .option("--source [kind]", `Where the session list comes from: ${WATCH_SOURCES.join(", ")}`, "auto");
}

/** The commander values of the closed-set flags: a string, or true for a flag given with no value. */
interface ClosedFlags {
    provider?: string | boolean;
    source?: string | boolean;
    reply?: string | boolean;
    format?: string | boolean;
}

/**
 * `--provider`, `--source`, `--reply` and `--format` as values. A flag with no value lets a terminal pick (several
 * providers at once); without a terminal, or with an unknown value, the values print with a filled command, exit
 * code 1 and null (stop). An unknown provider in a comma list is left to `sessionsFilter`, which names it.
 */
async function closedFlagValues(
    flags: ClosedFlags,
    verb: string[]
): Promise<{
    provider: string | undefined;
    source: string | undefined;
    reply: string | undefined;
    format: string | undefined;
} | null> {
    const tool = `tools ai ${verb.join(" ")}`;
    let provider = typeof flags.provider === "string" ? flags.provider : undefined;

    if (flags.provider === true) {
        if (!isInteractive()) {
            out.printlnErr(suggestEnumFlag(tool, "--provider", ACCOUNT_PROVIDER_ALIASES, { subcommand: verb }));
            process.exitCode = 1;
            return null;
        }

        const picked = await p.multiselect({
            message: "--provider values",
            options: ACCOUNT_PROVIDER_ALIASES.map((value) => ({ value, label: value })),
            required: true,
        });

        if (p.isCancel(picked)) {
            process.exitCode = 1;
            return null;
        }

        provider = picked.join(",");
    }

    const pick = (flag: string, given: unknown, values: readonly string[]) =>
        pickEnumFlag({ tool, subcommand: verb, flag, given, values });
    const source = await pick("--source", flags.source, WATCH_SOURCES);
    const reply = flags.reply === undefined ? undefined : await pick("--reply", flags.reply, WATCH_REPLY_MODES);
    const format = flags.format === undefined ? undefined : await pick("--format", flags.format, ["line", "jsonl"]);

    if (source === null || reply === null || format === null) {
        return null;
    }

    return { provider, source, reply, format };
}

function failWith(error: unknown): void {
    process.exitCode = 1;
    out.printlnErr(error instanceof Error ? error.message : String(error));
}

/** Colors and blocks only for a person at a terminal; an agent, a pipe or a Monitor gets plain text. */
function colorOn(): boolean {
    return pc.isColorSupported && process.stdout.isTTY === true;
}

function replyMode(value: string): WatchReplyMode {
    if (!(WATCH_REPLY_MODES as readonly string[]).includes(value)) {
        throw new Error(`--reply takes ${WATCH_REPLY_MODES.join(" or ")}, not "${value}"`);
    }

    return value === "line" ? "line" : "full";
}

function runStateId(): string {
    return `${RUN_STATE_PREFIX}${process.pid}-${Date.now()}`;
}

function sourceLine(origin: WatchOrigin, viaServer: boolean): string {
    const where =
        origin === "widget-roster"
            ? "the widget's live session roster"
            : "a cold read of the session roster, reused for 15 s (no widget watch runs)";
    return `[watch] source: ${where}${viaServer ? ", followed through the hub server" : ""}`;
}

function registerActive(sessions: Command): void {
    withFilterFlags(
        sessions
            .command("active")
            .description(
                "The sessions active in a window (newest record, or a live process): state, last reply, open decisions, sub-agents"
            )
    )
        .option("--json", "Print { generatedAt, origin, sinceMs, sessions }")
        .option("--reply [mode]", `How much of each last reply to show: ${WATCH_REPLY_MODES.join(", ")}`, "full")
        .action(async (given: Omit<SessionsFilterFlags, keyof ClosedFlags> & ClosedFlags & { json?: boolean }) => {
            try {
                const closed = await closedFlagValues(given, ["sessions", "active"]);
                if (!closed) {
                    return;
                }

                const flags: SessionsFilterFlags & { json?: boolean } = { ...given, ...closed };
                const { activeSessionsResult, filterArgv, sessionsFilter } = await import(
                    "@app/ai/lib/sessions/watch/args"
                );
                const filter = sessionsFilter(flags);
                const reply = replyMode(closed.reply ?? "full");

                if (flags.json) {
                    const { hubServerFirst } = await import("@app/hub/server/first");
                    const answered = await hubServerFirst({
                        argv: ["ai", "sessions", "active", "--json", ...filterArgv(flags)],
                        timeoutMs: 2_500,
                    });

                    if (answered && answered.exit === 0) {
                        out.print(answered.stdout);
                        return;
                    }
                }

                const result = await activeSessionsResult(filter);

                if (flags.json) {
                    out.print(asResult(result));
                    return;
                }

                const { renderEvent } = await import("@app/ai/lib/sessions/watch/format");
                const now = Date.now();
                const color = colorOn();
                for (const [index, session] of result.sessions.entries()) {
                    const event: WatchEvent = { kind: "snapshot", at: now, tag: `S${index + 1}`, session };
                    out.println(renderEvent(event, { now, reply, color }));
                }

                out.printlnErr(`${result.sessions.length} sessions · source ${result.origin}`);
            } catch (error) {
                failWith(error);
            }
        });
}

type WatchFlags = Omit<WatchRunFlags, keyof ClosedFlags> & ClosedFlags;

function registerWatch(sessions: Command): void {
    withFilterFlags(
        sessions
            .command("watch")
            .description(
                "Stream the active sessions for a Monitor or a terminal: a snapshot, then turn ends, questions, permissions, decisions and sub-agent starts and ends"
            )
    )
        .option(
            "--state-id <id>",
            "Remember what this watch already printed, so a re-armed watch prints no snapshot again, only new sessions"
        )
        .option("--batch <n>", "Event lines per flush after the snapshot; the rest follow one flush a second", "10")
        .option("--tick <dur>", "How often the sessions are read", "2s")
        .option("--until <dur>", "Stop after this long (default: until killed)")
        .option("--format [kind]", "line (for people and agents) or jsonl (one event object per line)", "line")
        .option("--reply [mode]", `How much of each reply to show: ${WATCH_REPLY_MODES.join(", ")}`, "full")
        .action(async (given: WatchFlags) => {
            try {
                const closed = await closedFlagValues(given, ["sessions", "watch"]);
                if (!closed) {
                    return;
                }

                const flags = { ...given, ...closed, format: closed.format ?? "line" };
                const [
                    { watchRunSettings, watchStreamArgv },
                    { renderEvent },
                    watchLib,
                    { hubServerStreamFirst, hubServerWanted },
                ] = await Promise.all([
                    import("@app/ai/lib/sessions/watch/args"),
                    import("@app/ai/lib/sessions/watch/format"),
                    import("@app/ai/lib/sessions/watch/watch"),
                    import("@app/hub/server/first"),
                ]);
                // Without --state-id the run still gets one for its own life, so the server's loop and this process's
                // fallback share one memory and a server restart prints no second snapshot.
                const watchFlags: WatchRunFlags = { ...flags, stateId: flags.stateId ?? runStateId() };
                const settings = watchRunSettings(watchFlags);
                const reply = replyMode(flags.reply ?? "full");
                // One --until for the whole run: a reconnect or the local fallback gets only the time that is left.
                const deadline = settings.untilMs > 0 ? Date.now() + settings.untilMs : undefined;
                const timeLeft = (): number | undefined => (deadline === undefined ? undefined : deadline - Date.now());

                const color = flags.format === "line" && colorOn();
                const show = (item: WatchStreamLine, viaServer: boolean): string => {
                    if ("origin" in item) {
                        return sourceLine(item.origin, viaServer);
                    }

                    return renderEvent(item, { reply, color });
                };
                // A reconnect to a restarted server repeats the source line (or its jsonl record); print it only when it
                // changes.
                let lastSource: string | undefined;
                const print = (all: string[]) => {
                    const lines = all.filter((line) => {
                        if (!line.startsWith("[watch] source:") && !line.startsWith('{"origin":')) {
                            return true;
                        }

                        const repeated = line === lastSource;
                        lastSource = line;
                        return !repeated;
                    });

                    if (lines.length > 0) {
                        out.print(`${lines.join("\n")}\n`);
                    }
                };

                await withInterrupt(
                    async (signal) => {
                        // The hub server's stream door runs the same loop with its warm caches; a server that restarts
                        // for new code is followed again. With no server (or no door), this process runs the loop.
                        // A server that drains for new code is answered by its successor within seconds: after a
                        // restart the watch waits for it (5 tries, 2 s apart) before it runs the loop here.
                        let afterRestart = 0;
                        // Only a stream that ended with its server may start the successor early; a missing server
                        // keeps the five-minute limit on starts.
                        let drained = false;
                        while (!signal.aborted) {
                            const left = timeLeft();
                            if (left !== undefined && left <= 0) {
                                return;
                            }

                            const end = await hubServerStreamFirst({
                                argv: watchStreamArgv({
                                    ...watchFlags,
                                    ...(left !== undefined ? { until: `${left}ms` } : {}),
                                }),
                                signal,
                                afterDrain: drained,
                                onLine: (line) => {
                                    if (flags.format === "jsonl") {
                                        print([line]);
                                        return;
                                    }

                                    const item = watchLib.parseWatchStreamLine(line);
                                    if (!item) {
                                        return;
                                    }

                                    try {
                                        print([show(item, true)]);
                                    } catch (err) {
                                        // A line this client cannot render still reaches the reader, raw.
                                        log.debug({ err }, "watch line could not be rendered; printing it raw");
                                        print([line]);
                                    }
                                },
                            });

                            if (!end) {
                                // No answer: a server that drains for new code (every commit restarts it), or none at
                                // all, which the first ask just started. Wait for it as after a restart (5 tries, 2 s
                                // apart) instead of running here for the whole watch.
                                if (afterRestart === 0 && hubServerWanted()) {
                                    afterRestart = 1;
                                }

                                if (afterRestart === 0 || afterRestart > 5) {
                                    break;
                                }

                                afterRestart++;
                                await Bun.sleep(Math.min(2_000, timeLeft() ?? 2_000));
                                continue;
                            }

                            if (end.reason === "done" || end.reason === "cancelled") {
                                return;
                            }

                            if (end.reason === "other-roots") {
                                break;
                            }

                            if (end.reason === "error") {
                                log.debug({ stderr: end.stderr }, "watch stream door failed; running the watch here");
                                break;
                            }

                            log.debug(
                                { reason: end.reason },
                                "watch stream ended with the server; following its successor"
                            );
                            afterRestart = 1;
                            drained = true;
                        }

                        const left = timeLeft();
                        if (signal.aborted || (left !== undefined && left <= 0)) {
                            return;
                        }

                        await watchLib.runWatch({
                            ...settings,
                            untilMs: left ?? 0,
                            signal,
                            write: (events, meta) => {
                                if (flags.format === "jsonl") {
                                    print(watchLib.watchJsonlLines(events, meta));
                                    return;
                                }

                                print([
                                    ...(meta.originChanged ? [sourceLine(meta.origin, false)] : []),
                                    ...events.map((event) => show(event, false)),
                                ]);
                            },
                        });
                    },
                    { handleTermination: true }
                );
            } catch (error) {
                log.warn({ err: error }, "sessions watch failed");
                failWith(error);
            }
        });
}

function registerCatchUp(sessions: Command): void {
    sessions
        .command("catch-up <session>")
        .description("The prompts and final replies of one session since a time, without tool calls or thinking")
        .option("--since <dur>", "How far back", "1h")
        .option("--max-chars <n>", "Characters per message at most", "1500")
        .addOption(sessionProviderOption())
        .option("--json", "Print { sessionId, since, messages: [{ at, role, text }] }")
        .action(
            async (
                query: string,
                flags: { since: string; maxChars: string; provider?: string | boolean; json?: boolean }
            ) => {
                try {
                    const sinceMs = parseDuration(flags.since);
                    const maxChars = Number(flags.maxChars);

                    if (!(sinceMs > 0)) {
                        throw new Error(`--since takes a duration such as 30m or 2h, not "${flags.since}"`);
                    }

                    if (!Number.isInteger(maxChars) || maxChars < 50) {
                        throw new Error(`--max-chars takes a whole number of 50 or more, not "${flags.maxChars}"`);
                    }

                    const picked = await pickSessionProvider(flags.provider, ["sessions", "catch-up", query]);
                    if (!picked) {
                        return;
                    }

                    const [{ resolveTranscript }, { allTranscriptTurns, transcriptTailEnvelope }] = await Promise.all([
                        import("@genesiscz/utils/ai/transcripts/resolve"),
                        import("@genesiscz/utils/ai/transcripts/load"),
                    ]);
                    const resolved = await resolveTranscript(query, {}, picked.provider);
                    const cutoff = Date.now() - sinceMs;
                    // Every turn since the cutoff: the end of the file as far back as it reaches, else the whole file.
                    const turns =
                        (await transcriptTailEnvelope(resolved, 0, { since: cutoff }))?.turns ??
                        (await allTranscriptTurns(resolved));
                    const clip = (text: string) => (text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text);
                    const messages = turns
                        .filter((turn) => turn.role === "user" || turn.role === "assistant")
                        .filter((turn) => turn.text.trim() && !turn.parts?.some((part) => part.kind !== "user"))
                        .flatMap((turn) =>
                            turn.at !== null && Date.parse(turn.at) >= cutoff
                                ? [{ at: turn.at, role: turn.role, text: clip(turn.text.trim()) }]
                                : []
                        );

                    if (flags.json) {
                        out.print(
                            asResult({ sessionId: resolved.sessionId, since: new Date(cutoff).toISOString(), messages })
                        );
                        return;
                    }

                    for (const message of messages) {
                        const who = message.role === "user" ? "you" : "agent";
                        out.println(`── ${formatLocalDateTimeStamp(new Date(message.at))} ${who}\n${message.text}\n`);
                    }

                    if (messages.length === 0) {
                        out.printlnErr(`No prompt or reply in ${clipOneLine(query, 40)} since ${flags.since} ago.`);
                    }
                } catch (error) {
                    failWith(error);
                }
            }
        );
}

function registerDialogShow(dialog: Command): void {
    dialog
        .command("show <session>")
        .description(
            "The dialog a Claude session's screen shows now (a permission prompt, a question): its options and the answer command"
        )
        .option("--json", "Print { sessionId, dialog } (dialog null when the screen shows none)")
        .action(async (sessionId: string, flags: { json?: boolean }) => {
            try {
                const { screenDialog } = await import("@app/ai/lib/sessions/watch/dialog");
                const { answerCommand } = await import("@app/ai/lib/sessions/watch/format");
                const dialog = await screenDialog(sessionId);

                if (flags.json) {
                    out.print(asResult({ sessionId, dialog }));
                    return;
                }

                if (!dialog) {
                    process.exitCode = 1;
                    out.printlnErr(`The screen of ${sessionId} shows no dialog, or the session has no cmux pane.`);
                    return;
                }

                const lines = [
                    ...(dialog.title ? [pc.bold(dialog.title)] : []),
                    ...(dialog.body ? [pc.dim(dialog.body)] : []),
                    dialog.question,
                    ...dialog.options.map(
                        (option, index) => `${index === dialog.selected ? pc.cyan("❯") : " "} ${index + 1}. ${option}`
                    ),
                    pc.dim(`answer: ${answerCommand(sessionId, dialog)}`),
                ];
                out.println(lines.join("\n"));
            } catch (error) {
                failWith(error);
            }
        });
}

function registerDialogAnswer(dialog: Command): void {
    dialog
        .command("answer <session> <option>")
        .description(
            "Press an option (1-9 or a-i) of the dialog on a Claude session's screen; only while the dialog still has the fingerprint you saw"
        )
        .requiredOption(
            "--expected <fingerprint>",
            "The dialog's fingerprint from `ai sessions dialog show` or the watch"
        )
        .option("--json", "Print the outcome as JSON")
        .action(async (sessionId: string, option: string, flags: { expected: string; json?: boolean }) => {
            try {
                const { answerScreenDialog } = await import("@app/ai/lib/sessions/watch/dialog");
                const outcome = await answerScreenDialog({ sessionId, option, expected: flags.expected });

                if (flags.json) {
                    out.print(asResult(outcome));
                } else if (outcome.kind === "pressed") {
                    const after = outcome.after
                        ? `The screen still shows a dialog: ${outcome.after.question}`
                        : "The dialog is gone from the screen.";
                    out.println(`Pressed ${outcome.option}. ${outcome.label}\n${after}`);
                } else {
                    out.printlnErr(`Nothing was pressed: ${outcome.reason}.`);
                }

                if (outcome.kind === "refused") {
                    process.exitCode = 1;
                }
            } catch (error) {
                failWith(error);
            }
        });
}

/** `ai sessions active | watch | catch-up | dialog show | dialog answer`: follow agent sessions from another agent (a T3 thread, a Monitor). */
export function registerSessionsWatchCommands(sessions: Command): void {
    registerActive(sessions);
    registerWatch(sessions);
    registerCatchUp(sessions);
    const dialog = sessions
        .command("dialog")
        .description("A Claude session's open dialog (a permission prompt, a question): show it, or answer it");
    registerDialogShow(dialog);
    registerDialogAnswer(dialog);
}
