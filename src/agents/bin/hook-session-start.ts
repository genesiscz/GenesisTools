#!/usr/bin/env bun
// SessionStart: the standing orders in force (`orders.deliver`), for a session that is new, was resumed or was compacted.
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { loadHooksConfig, megabytes } from "../lib/hooks/config";
import { hookDiag, logDecision, setDiagLogPath, setMaxLogBytes } from "../lib/hooks/log";
import { allOrders } from "../lib/hooks/orders";
import { normalizeEvent, parseHookPayload } from "../lib/hooks/payload";
import { addPoolPath } from "../lib/hooks/pool-path";
import { readHookState, safeSessionId, updateHookState } from "../lib/hooks/state";

if (env.agents.areHooksDisabled()) {
    process.exit(0);
}

const config = loadHooksConfig();

setDiagLogPath(config.logPath);
setMaxLogBytes(megabytes(config.maxLogMB));

const payload = parseHookPayload(await Bun.stdin.text());
const session = safeSessionId(payload?.sessionId);

// Before the orders below, which can end this hook.
if (session && normalizeEvent(payload?.event) === "sessionstart") {
    addPoolPath(session);
}

if (!payload || !session || normalizeEvent(payload.event) !== "sessionstart" || !config.orders.deliver) {
    process.exit(0);
}

try {
    const before = readHookState(session).orders;
    const { text, seen } = allOrders({ sessionId: session, cwd: payload.cwd, seen: before });

    if (text) {
        logDecision(
            {
                at: new Date().toISOString(),
                phase: "orders",
                harness: payload.harness,
                session,
                decision: config.shadow ? "shadow" : "delivered",
                reason: `session start: ${text.slice(0, 400)}`,
            },
            config.logPath
        );

        // A shadowed hook delivered nothing, so it remembers nothing as delivered.
        if (!config.shadow) {
            process.stdout.write(
                SafeJSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } })
            );
            await updateHookState(session, (state) => {
                state.orders = seen;
            });
        }
    }
} catch (err) {
    hookDiag("The standing orders could not be read; the session starts without them", { err });
}
