import type { SessionsFilterFlags } from "@app/ai/lib/sessions/watch/args";
import { asResult } from "@genesiscz/utils/cli/result";
import { parseArgv, stringFlag } from "../argv";
import { type CallDoor, failed, ok } from "./types";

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
