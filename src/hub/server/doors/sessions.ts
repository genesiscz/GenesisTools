import type { SessionsFilterFlags, WatchRunFlags } from "@app/ai/lib/sessions/watch/args";
import { asResult } from "@genesiscz/utils/cli/result";
import { parseArgv, stringFlag } from "../argv";
import { type CallDoor, failed, ok, type StreamDoor } from "./types";

const COMMAND = ["ai", "sessions", "active"] as const;

/**
 * `ai sessions active --json [--since d] [--provider l] [--exclude-host l] [--include-host l] [--exclude-session l]
 * [--source s]`: the active sessions with their state, last reply, open decisions and sub-agents. A value the CLI
 * would refuse is refused here as an error, and the caller then runs the command itself and prints the CLI's message.
 */
export const sessionsActiveDoor: CallDoor<SessionsFilterFlags> = {
    kind: "call",
    name: "ai sessions active --json",
    command: COMMAND,
    match(argv) {
        const parsed = parseArgv(argv, {
            command: COMMAND,
            positionals: 0,
            flags: {
                "--json": "bool",
                "--since": "value",
                "--provider": "value",
                "--exclude-host": "value",
                "--include-host": "value",
                "--exclude-session": "value",
                "--source": "value",
            },
        });

        if (parsed?.flags.get("--json") !== true) {
            return null;
        }

        return {
            since: stringFlag(parsed, "--since"),
            provider: stringFlag(parsed, "--provider"),
            excludeHost: stringFlag(parsed, "--exclude-host"),
            includeHost: stringFlag(parsed, "--include-host"),
            excludeSession: stringFlag(parsed, "--exclude-session"),
            source: stringFlag(parsed, "--source"),
        };
    },
    async run(flags, { signal }) {
        try {
            signal.throwIfAborted();
            const { activeSessionsResult, sessionsFilter } = await import("@app/ai/lib/sessions/watch/args");
            return ok(asResult(await activeSessionsResult(sessionsFilter(flags))));
        } catch (error) {
            return failed(error);
        }
    },
};

const WATCH_COMMAND = ["ai", "sessions", "watch"] as const;

/**
 * `ai sessions watch --format jsonl [the filter flags] [--state-id i] [--batch n] [--tick d] [--until d]`: the session
 * watch as a subscription, so every watcher shares this server's warm turn-state and decision caches. It writes the
 * same jsonl lines as the CLI's `--format jsonl`; the CLI renders them (colors, whole replies) on its side.
 */
export const sessionsWatchDoor: StreamDoor<WatchRunFlags> = {
    kind: "stream",
    name: "ai sessions watch --format jsonl",
    command: WATCH_COMMAND,
    match(argv) {
        const parsed = parseArgv(argv, {
            command: WATCH_COMMAND,
            positionals: 0,
            flags: {
                "--format": "value",
                "--since": "value",
                "--provider": "value",
                "--exclude-host": "value",
                "--include-host": "value",
                "--exclude-session": "value",
                "--source": "value",
                "--state-id": "value",
                "--batch": "value",
                "--tick": "value",
                "--until": "value",
            },
        });

        if (!parsed || stringFlag(parsed, "--format") !== "jsonl") {
            return null;
        }

        return {
            since: stringFlag(parsed, "--since"),
            provider: stringFlag(parsed, "--provider"),
            excludeHost: stringFlag(parsed, "--exclude-host"),
            includeHost: stringFlag(parsed, "--include-host"),
            excludeSession: stringFlag(parsed, "--exclude-session"),
            source: stringFlag(parsed, "--source"),
            stateId: stringFlag(parsed, "--state-id"),
            batch: stringFlag(parsed, "--batch"),
            tick: stringFlag(parsed, "--tick"),
            until: stringFlag(parsed, "--until"),
        };
    },
    async stream(flags, { signal, write }) {
        try {
            const [{ watchRunSettings }, { runWatch, watchJsonlLines }] = await Promise.all([
                import("@app/ai/lib/sessions/watch/args"),
                import("@app/ai/lib/sessions/watch/watch"),
            ]);
            await runWatch({
                ...watchRunSettings(flags),
                signal,
                write: (events, meta) => {
                    for (const line of watchJsonlLines(events, meta)) {
                        write(line);
                    }
                },
            });
            return ok("");
        } catch (error) {
            return failed(error);
        }
    },
};
