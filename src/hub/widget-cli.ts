import { decisionFindArgv } from "@app/claude/lib/cmux/transcript-find";
import { readInboxGroupEntries } from "@app/question/lib/inbox/unread";
import { untilAborted } from "@genesiscz/utils/async";
import { CODE_CHANGED_EXIT, onLoadedCodeChange } from "@genesiscz/utils/bun/loaded-modules";
import { execToolInteractive, runTool } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { writeStdoutStrict } from "@genesiscz/utils/cli/stdout";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { runningWidgetRoot } from "@genesiscz/utils/macos/native-inbox";
import { Command } from "commander";
import { prepareWidgetAsset } from "./lib/composer/assets";
import { widgetDispatcher } from "./lib/composer/dispatch";
import { processWidgetOutbox } from "./lib/composer/engine";
import { performWidgetAction } from "./lib/widget/actions";
import { readWidgetMessageBody, readWidgetReceiptContext } from "./lib/widget/context";
import { readWidgetText } from "./lib/widget/readback";
import { oneShotWidgetSources } from "./lib/widget/roster-cache";
import {
    attachShelfItem,
    captureShelfImage,
    importShelfFile,
    listWidgetShelf,
    readShelfAttachment,
    removeShelfItem,
    stageShelfImage,
    stageShelfMedia,
} from "./lib/widget/shelf";
import { discoverWidgetCatalog, widgetInboxWindow, widgetSnapshot } from "./lib/widget/snapshot";
import { mutateWidgetState, readWidgetState } from "./lib/widget/storage";
import { StdinLines, watchWidget, widgetDecisionLine, widgetSelectionLine } from "./lib/widget/watch";
import { registerWidgetTasks } from "./widget-tasks-cli";
import { registerWidgetVoiceNotes } from "./widget-voice-notes-cli";

const program = new Command().name("hub");
const widget = program
    .command("widget")
    .description("Native widget data, media and ordered outgoing messages")
    .option("--state-root <directory>", "Widget state/assets directory, independent of shared session history");
registerWidgetTasks(widget);
registerWidgetVoiceNotes(widget);
widget
    .command("message-body <id>")
    .description("Read the full question and markdown body of a stored inbox entry")
    .action(async (id: string) => {
        out.result(await readWidgetMessageBody(id));
    });
widget
    .command("answer-group <id>")
    .description("Read the earlier entries of an inbox group: the unread ones first, then the read ones")
    .option("--limit <n>", "Maximum earlier answers (1 to 20)", "5")
    .action(async (id: string, options: { limit: string }, command) => {
        const root = command.optsWithGlobals().stateRoot;
        const request = { id, limit: Number(options.limit) };
        const now = Date.now();
        const window = widgetInboxWindow((await readWidgetState(root)).inboxClearedAt, now);
        const entries = readInboxGroupEntries({ ...request, window: { ...window, staleBefore: 0 } });

        // When all candidates qualify by age alone, the roster cannot affect membership.
        if (entries.every((entry) => entry.at >= window.staleBefore)) {
            out.result({ entries });
            return;
        }

        const snapshot = await widgetSnapshot({
            root,
            now,
            sources: await oneShotWidgetSources(root),
            answerGroup: request,
        });
        out.result({ entries: snapshot.groupEntries ?? [] });
    });
widget
    .command("pin <session>")
    .requiredOption("--provider <provider>")
    .action(async (session: string, options, command) => {
        const root = command.optsWithGlobals().stateRoot;
        const snapshot = await widgetSnapshot({
            root,
            sources: await oneShotWidgetSources(root, { requireComplete: true }),
        });
        const candidates = snapshot.sessions.filter(
            (entry) => entry.target.sessionId === session && entry.target.provider === options.provider
        );
        if (candidates.length !== 1) {
            throw new Error("Choose the exact session in Widget sessions; its identity is unavailable or ambiguous.");
        }
        out.result(
            await performWidgetAction({ root, input: { action: "visibility", key: candidates[0].key, pinned: true } })
        );
    });
widget
    .command("show-decision <session> <number>")
    .description(
        "Show a decision: its popup in the running widget, or without a running widget, its chat (claude cmux find)"
    )
    .option("--at <at>", "where the link was clicked, passed to the chat fallback")
    .action(async (session: string, number: string, options: { at?: string }, command) => {
        const id = `d_${number}_${session}`;
        const root = runningWidgetRoot({ root: command.optsWithGlobals().stateRoot });
        if (root) {
            await mutateWidgetState(root, (state) => {
                state.showDecision = { id, at: Date.now() };
            });
            logger.info({ id }, "show-decision: asked the running widget");
            out.result({ shown: "widget", id });
            return;
        }

        logger.info({ id }, "show-decision: no running widget, showing it in its chat");
        const result = await execToolInteractive(decisionFindArgv({ session, number, at: options.at }));
        process.exitCode = result.exitCode;
    });
widget
    .command("discover")
    .description("Refresh the shared session catalog and agent roster independently of inbox snapshots")
    .action(async () => {
        out.result(await discoverWidgetCatalog());
    });
widget
    .command("snapshot")
    .option("--selected <key>")
    .option("--json")
    .action(async (options, command) => {
        const root = command.optsWithGlobals().stateRoot;
        out.result(
            await widgetSnapshot({ root, selectedKey: options.selected, sources: await oneShotWidgetSources(root) })
        );
    });
/**
 * How long `hub widget call` may stay alive after its action settled. GenesisTools.app reads the answer only once the
 * process exits, and a decision write starts best-effort work it does not await (the banner and Telegram retraction of
 * `closeNoticeItemsLater`): one Telegram edit that got no answer held a call for 120 s after its decisions were
 * delivered, and the widget reported them as not sent (2026-11-05). Longer than `TELEGRAM_REQUEST_TIMEOUT_SECONDS`, so a
 * bounded retraction still ends by itself; the action itself, and so every delivery, has finished before this starts.
 */
const WIDGET_CALL_SETTLE_MS = 15_000;

function endWidgetCallWithin(ms: number): void {
    setTimeout(() => {
        logger.warn({ ms }, "hub widget call: background work still running after the answer; ending the process");
        process.exit();
    }, ms).unref();
}

widget
    .command("call")
    .requiredOption("--input <file>", "JSON action request")
    .action(async (options, command) => {
        try {
            const input: unknown = SafeJSON.parse(await Bun.file(options.input).text());
            await withInterrupt(
                async (signal) => {
                    const result = await performWidgetAction({
                        root: command.optsWithGlobals().stateRoot,
                        input,
                        signal,
                    });
                    out.result(result ?? { ok: true });
                },
                { handleTermination: true }
            );
        } finally {
            endWidgetCallWithin(WIDGET_CALL_SETTLE_MS);
        }
    });
widget
    .command("context <id>")
    .description("Read the stored receipt source and a bounded nearby transcript window")
    .requiredOption("--key <key>", "Exact Widget provider/session key")
    .option("--before <turns>", "Context turns before the match (0–10)", Number, 2)
    .option("--after <turns>", "Context turns after the match (0–10)", Number, 2)
    .option("--json")
    .action(async (id: string, options, command) => {
        await withInterrupt(
            async (signal) => {
                out.result(
                    await readWidgetReceiptContext({
                        id,
                        key: options.key,
                        root: command.optsWithGlobals().stateRoot,
                        before: options.before,
                        after: options.after,
                        signal,
                    })
                );
            },
            { handleTermination: true }
        );
    });
widget.command("prepare <id>").action(async (id: string, _options, command) => {
    await withInterrupt(
        async (signal) => {
            await prepareWidgetAsset({ root: command.optsWithGlobals().stateRoot, id, signal });
            out.result({ prepared: true });
        },
        { handleTermination: true }
    );
});
widget.command("dispatch").action(async (_options, command) => {
    await withInterrupt(
        async (signal) => {
            await processWidgetOutbox({
                root: command.optsWithGlobals().stateRoot,
                dispatcher: widgetDispatcher({ signal }),
                signal,
            });
            out.result({ processed: true });
        },
        { handleTermination: true }
    );
});
widget
    .command("watch")
    .option("--selected <key>")
    .option("--stop-on-stdin")
    .option(
        "--restart-on-code-change",
        `Exit with status ${CODE_CHANGED_EXIT} once the code this watch loaded changes, so the widget starts it again`
    )
    .action(async (options, command) => {
        await withInterrupt(
            async (signal) => {
                const owner = new AbortController();
                const abort = () => owner.abort();
                signal.addEventListener("abort", abort, { once: true });
                // A resident watch runs the code it loaded: a later commit reaches it only through a restart. The
                // widget passes the flag and starts the watch again on this status without an error; an older app
                // never passes it, so it is never cut off (DECISION 47, 2026-11-07).
                let codeChanged = false;
                const stopCodeWatch = options.restartOnCodeChange
                    ? onLoadedCodeChange({
                          root: new URL("../../", import.meta.url).pathname,
                          startedAt: Date.now(),
                          onChanged: () => {
                              logger.info("widget watch: its code changed since start; exiting for a restart");
                              codeChanged = true;
                              owner.abort();
                          },
                      })
                    : () => {};
                const selections = new Set<(key: string, decision?: { id: string; token: string }) => void>();
                let pendingSelection: { key: string; decision?: { id: string; token: string } } | undefined;
                const attention = new Set<(away: boolean) => void>();
                let away = false;
                let reuseSessions = false;
                let sentSessions: Awaited<ReturnType<typeof widgetSnapshot>>["sessions"] | undefined;
                const lines = new StdinLines((line) => {
                    if (line.trim() === '{"reuseSessions":true}') {
                        reuseSessions = true;
                        return;
                    }
                    if (line.trim() === '{"away":true}' || line.trim() === '{"away":false}') {
                        away = line.includes("true");
                        for (const listener of attention) {
                            listener(away);
                        }
                        return;
                    }
                    const key = widgetSelectionLine(line);
                    if (!key) {
                        return;
                    }

                    const decision = widgetDecisionLine(line);
                    if (selections.size === 0) {
                        pendingSelection = { key, decision };
                    }
                    for (const listener of selections) {
                        listener(key, decision);
                    }
                });
                if (options.stopOnStdin) {
                    process.stdin.on("end", abort);
                    process.stdin.on("data", lines.push);
                    process.stdin.resume();
                    if (process.stdin.readableEnded) {
                        owner.abort();
                    }
                }
                try {
                    await watchWidget({
                        root: command.optsWithGlobals().stateRoot,
                        selectedKey: options.selected,
                        signal: owner.signal,
                        emit: async (snapshot, serialized) => {
                            // Only an opted-in reader can carry the last roster across lines of this stream.
                            const line =
                                reuseSessions && sentSessions && Bun.deepEquals(sentSessions, snapshot.sessions)
                                    ? SafeJSON.stringify(
                                          { ...snapshot, sessions: [], reuseSessions: true },
                                          { strict: true }
                                      )
                                    : serialized;
                            try {
                                owner.signal.throwIfAborted();
                                await untilAborted(writeStdoutStrict(`${line}\n`), owner.signal);
                            } catch (error) {
                                owner.abort(error);
                                throw error;
                            }
                            if (reuseSessions) {
                                sentSessions = snapshot.sessions;
                            }
                        },
                        selections: (listener) => {
                            selections.add(listener);
                            if (pendingSelection) {
                                const pending = pendingSelection;
                                pendingSelection = undefined;
                                listener(pending.key, pending.decision);
                            }
                            return () => selections.delete(listener);
                        },
                        attention: (listener) => {
                            attention.add(listener);
                            listener(away);
                            return () => attention.delete(listener);
                        },
                    });
                } finally {
                    stopCodeWatch();
                    signal.removeEventListener("abort", abort);
                    process.stdin.removeListener("end", abort);
                    process.stdin.removeListener("data", lines.push);
                    if (options.stopOnStdin) {
                        process.stdin.pause();
                    }
                }

                // The widget keeps stdin open while it waits for the exit, and an open stdin keeps this process alive:
                // measured 2026-11-07, the watch cleaned up and then waited 80 s for the pipe to close.
                if (codeChanged) {
                    process.exit(CODE_CHANGED_EXIT);
                }
            },
            { handleTermination: true }
        );
    });
widget
    .command("readback")
    .requiredOption("--input <file>", "UTF-8 visible card text")
    .action(async (options) => {
        await withInterrupt(
            async (signal) => {
                await readWidgetText({ text: await Bun.file(options.input).text(), signal });
                out.result({ finished: true });
            },
            { handleTermination: true }
        );
    });
const shelf = widget.command("shelf").description("Stage captures and files before choosing an inbox recipient");
shelf
    .command("list")
    .option("--json")
    .action(async (_options, command) => {
        out.result(await listWidgetShelf(command.optsWithGlobals().stateRoot));
    });
shelf.command("import <input>").action(async (input: string, _options, command) => {
    await withInterrupt(
        async (signal) => {
            out.result(await importShelfFile({ root: command.optsWithGlobals().stateRoot, input, signal }));
        },
        { handleTermination: true }
    );
});
shelf
    .command("image <input>")
    .description("Stage an image for later attachment")
    .action(async (input: string, _options, command) => {
        await withInterrupt(
            async (signal) => {
                out.result(await stageShelfImage({ root: command.optsWithGlobals().stateRoot, input, signal }));
            },
            { handleTermination: true }
        );
    });
shelf
    .command("video <input>")
    .description(
        "Stage a screen recording for later attachment; attached, it gets the frame review a pasted video gets"
    )
    .option("--name <name>", "The name the shelf shows")
    .action(async (input: string, options: { name?: string }, command) => {
        await withInterrupt(
            async (signal) => {
                out.result(
                    await stageShelfMedia({
                        root: command.optsWithGlobals().stateRoot,
                        input,
                        name: options.name,
                        signal,
                        type: "video",
                    })
                );
            },
            { handleTermination: true }
        );
    });
shelf.command("capture").action(async (_options, command) => {
    await withInterrupt(
        async (signal) => {
            out.result(await captureShelfImage({ root: command.optsWithGlobals().stateRoot, signal }));
        },
        { handleTermination: true }
    );
});
shelf.command("remove <id>").action(async (id: string, _options, command) => {
    await removeShelfItem({ root: command.optsWithGlobals().stateRoot, id });
    out.result({ removed: true });
});
shelf
    .command("attachment <id>")
    .requiredOption("--session-key <key>")
    .action(async (id: string, options, command) => {
        out.result(
            await readShelfAttachment({ root: command.optsWithGlobals().stateRoot, id, key: options.sessionKey })
        );
    });
shelf
    .command("attach <id>")
    .requiredOption("--session-key <key>")
    .action(async (id: string, options, command) => {
        out.result(await attachShelfItem({ root: command.optsWithGlobals().stateRoot, id, key: options.sessionKey }));
    });

await runTool(program, { tool: "hub" });
