import type { SessionsFilterFlags } from "@app/ai/lib/sessions/watch/args";
import { DEFAULT_WATCH_WINDOW, WATCH_SOURCES, type WatchEvent } from "@app/ai/lib/sessions/watch/types";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { asResult } from "@genesiscz/utils/cli/result";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { env } from "@genesiscz/utils/env";
import { parseDuration } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { nativeRootsKey } from "@genesiscz/utils/providers/session-paths";
import { clipOneLine } from "@genesiscz/utils/string";
import type { Command } from "commander";
import { pickSessionProvider, sessionProviderOption } from "./session-provider";

const log = logger.child({ component: "ai:sessions-watch" });

function withFilterFlags(command: Command): Command {
    return command
        .option(
            "--since <dur>",
            "Sessions whose newest record of any kind is this recent, or whose process runs",
            DEFAULT_WATCH_WINDOW
        )
        .option("--provider <list>", "Only these providers, comma-separated: claude, codex, grok")
        .option("--exclude-host <list>", "Leave out sessions hosted by these apps, comma-separated (t3)")
        .option("--include-host <list>", "Only these hosts, comma-separated; none = a terminal, cmux or an IDE")
        .option("--exclude-session <list>", "Leave out these session ids or prefixes (6+ characters), comma-separated")
        .option("--source <kind>", `Where the session list comes from: ${WATCH_SOURCES.join(", ")}`, "auto");
}

/** The argv the hub server's door matches: the same flags, in the form `parseArgv` reads. */
function activeArgv(flags: SessionsFilterFlags): string[] {
    const argv = ["ai", "sessions", "active", "--json"];
    const pairs: Array<[string, string | undefined]> = [
        ["--since", flags.since],
        ["--provider", flags.provider],
        ["--exclude-host", flags.excludeHost],
        ["--include-host", flags.includeHost],
        ["--exclude-session", flags.excludeSession],
        ["--source", flags.source],
    ];

    for (const [flag, value] of pairs) {
        if (value !== undefined) {
            argv.push(flag, value);
        }
    }

    return argv;
}

function failWith(error: unknown): void {
    process.exitCode = 1;
    out.printlnErr(error instanceof Error ? error.message : String(error));
}

function registerActive(sessions: Command): void {
    withFilterFlags(
        sessions
            .command("active")
            .description(
                "The sessions active in a window (any record, or a live process): state, last reply, open decisions, sub-agents"
            )
    )
        .option("--json", "Print { generatedAt, origin, sinceMs, sessions }")
        .action(async (flags: SessionsFilterFlags & { json?: boolean }) => {
            try {
                const { activeSessionsResult, sessionsFilter } = await import("@app/ai/lib/sessions/watch/args");
                const filter = sessionsFilter(flags);

                if (flags.json && env.tools.hubServerEnabled()) {
                    const { callHubServer } = await import("@app/hub/server/client");
                    // A resident hub server answers from its warm caches; with none, this process does the work.
                    const answered = await callHubServer({
                        argv: activeArgv(flags),
                        timeoutMs: 2_500,
                        rootsKey: nativeRootsKey(),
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

                const { eventLine } = await import("@app/ai/lib/sessions/watch/format");
                const now = Date.now();
                for (const [index, session] of result.sessions.entries()) {
                    const event: WatchEvent = { kind: "snapshot", at: now, tag: `S${index + 1}`, session };
                    out.println(eventLine(event, now));
                }

                out.printlnErr(`${result.sessions.length} sessions · source ${result.origin}`);
            } catch (error) {
                failWith(error);
            }
        });
}

function registerWatch(sessions: Command): void {
    withFilterFlags(
        sessions
            .command("watch")
            .description(
                "Stream the active sessions as lines for a Monitor: a snapshot, then turn ends, questions, permissions, decisions and sub-agent starts and ends"
            )
    )
        .option(
            "--state-id <id>",
            "Remember what this watch already printed, so a re-armed watch prints no snapshot again, only new sessions"
        )
        .option("--batch <n>", "Event lines per flush; the rest follow on the next tick", "10")
        .option("--tick <dur>", "How often the sessions are read", "2s")
        .option("--until <dur>", "Stop after this long (default: until killed)")
        .option("--format <kind>", "line or jsonl", "line")
        .action(
            async (
                flags: SessionsFilterFlags & {
                    stateId?: string;
                    batch: string;
                    tick: string;
                    until?: string;
                    format: string;
                }
            ) => {
                try {
                    const [{ sessionsFilter }, { eventLine }, { runWatch }] = await Promise.all([
                        import("@app/ai/lib/sessions/watch/args"),
                        import("@app/ai/lib/sessions/watch/format"),
                        import("@app/ai/lib/sessions/watch/watch"),
                    ]);
                    const filter = sessionsFilter(flags);
                    const batch = Number(flags.batch);
                    const tickMs = parseDuration(flags.tick);
                    const untilMs = flags.until ? parseDuration(flags.until) : 0;

                    if (!Number.isInteger(batch) || batch < 1) {
                        throw new Error(`--batch takes a whole number above 0, not "${flags.batch}"`);
                    }

                    if (!(tickMs >= 500)) {
                        throw new Error(`--tick takes a duration of at least 500ms, not "${flags.tick}"`);
                    }

                    if (flags.format !== "line" && flags.format !== "jsonl") {
                        throw new Error(`--format takes line or jsonl, not "${flags.format}"`);
                    }

                    await withInterrupt(
                        (signal) =>
                            runWatch({
                                ...filter,
                                ...(flags.stateId ? { stateId: flags.stateId } : {}),
                                batch,
                                tickMs,
                                untilMs,
                                signal,
                                write: (events, meta) => {
                                    const lines: string[] = [];

                                    if (meta.originChanged && flags.format === "line") {
                                        lines.push(
                                            meta.origin === "widget-roster"
                                                ? "[watch] source: the widget's live session roster"
                                                : "[watch] source: an own scan every 15 s (no widget watch runs)"
                                        );
                                    }

                                    for (const event of events) {
                                        lines.push(
                                            flags.format === "jsonl"
                                                ? SafeJSON.stringify(event, { strict: true })
                                                : eventLine(event)
                                        );
                                    }

                                    if (lines.length > 0) {
                                        out.print(`${lines.join("\n")}\n`);
                                    }
                                },
                            }),
                        { handleTermination: true }
                    );
                } catch (error) {
                    log.warn({ err: error }, "sessions watch failed");
                    failWith(error);
                }
            }
        );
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

                    const picked = await pickSessionProvider(flags.provider, ["ai", "sessions", "catch-up", query]);
                    if (!picked) {
                        return;
                    }

                    const [{ resolveTranscript }, { transcriptEnvelope, transcriptTailEnvelope }] = await Promise.all([
                        import("@genesiscz/utils/ai/transcripts/resolve"),
                        import("@genesiscz/utils/ai/transcripts/load"),
                    ]);
                    const resolved = await resolveTranscript(query, {}, picked.provider);
                    const envelope =
                        (await transcriptTailEnvelope(resolved, 400)) ??
                        (await transcriptEnvelope(resolved, { offset: 0, limit: 100_000 }));
                    const cutoff = Date.now() - sinceMs;
                    const messages = envelope.turns
                        .filter((turn) => turn.role === "user" || turn.role === "assistant")
                        .filter((turn) => turn.text.trim() && !turn.parts?.some((part) => part.kind !== "user"))
                        .filter((turn) => turn.at !== null && Date.parse(turn.at) >= cutoff)
                        .map((turn) => ({ at: turn.at as string, role: turn.role, text: turn.text.trim() }));

                    if (flags.json) {
                        out.print(
                            asResult({ sessionId: envelope.sessionId, since: new Date(cutoff).toISOString(), messages })
                        );
                        return;
                    }

                    for (const message of messages) {
                        const who = message.role === "user" ? "you" : "agent";
                        const text =
                            message.text.length > maxChars ? `${message.text.slice(0, maxChars - 1)}…` : message.text;
                        out.println(`── ${formatLocalDateTimeStamp(new Date(message.at))} ${who}\n${text}\n`);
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

/** `ai sessions active | watch | catch-up`: follow agent sessions from another agent (a T3 thread, a Monitor). */
export function registerSessionsWatchCommands(sessions: Command): void {
    registerActive(sessions);
    registerWatch(sessions);
    registerCatchUp(sessions);
}
