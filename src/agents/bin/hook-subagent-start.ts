#!/usr/bin/env bun
// Claude Code's `SubagentStart` hook, the context of a new subagent: the standing orders in force (`orders.deliver`) and
// one line that tells it to edit with `genesis_replace` (`replaceNudge`). It never fails a start: every error is logged
// and the hook stays silent.
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { loadHooksConfig, megabytes } from "../lib/hooks/config";
import { hookDiag, setDiagLogPath, setMaxLogBytes } from "../lib/hooks/log";
import { allOrders } from "../lib/hooks/orders";
import { harnessHookFacts, normalizeEvent, parseHookPayload } from "../lib/hooks/payload";
import {
    decideReplaceNudge,
    isReplaceServerConfigured,
    nudgesAnySubagent,
    type ReplaceNudgeFacts,
    readAgentTools,
} from "../lib/hooks/sections/replace-nudge";

if (env.agents.areHooksDisabled()) {
    process.exit(0);
}

try {
    const config = loadHooksConfig();

    setDiagLogPath(config.logPath);
    setMaxLogBytes(megabytes(config.maxLogMB));

    const payload = parseHookPayload(await Bun.stdin.text());

    const starts = payload && normalizeEvent(payload.event) === "subagentstart" ? payload : null;
    const context: string[] = [];

    // A harness whose hook does not reach the new subagent would hand the orders to nobody.
    if (starts?.sessionId && config.orders.deliver && harnessHookFacts(starts.caller)?.subagentStart) {
        try {
            const { text } = allOrders({ sessionId: starts.sessionId, cwd: starts.cwd });

            if (text) {
                context.push(text);
            }
        } catch (err) {
            hookDiag("The standing orders could not be read; the subagent starts without them", { err });
        }
    }

    // Nothing in here may cost the subagent its orders.
    try {
        if (starts && nudgesAnySubagent(config.replaceNudge)) {
            let server: ReplaceNudgeFacts["server"] = "unreadable";

            try {
                server = isReplaceServerConfigured(starts.cwd) ? "configured" : "absent";
            } catch (err) {
                hookDiag("Could not read the MCP configuration; no edit nudge", { err });
            }

            const verdict = decideReplaceNudge({
                caller: starts.caller,
                settings: config.replaceNudge,
                agentType: starts.agentType,
                agentTools: readAgentTools(starts.agentType, starts.cwd),
                server,
            });

            if (verdict.speak) {
                context.push(verdict.text);
            }
        }
    } catch (err) {
        hookDiag("The edit nudge failed; the subagent starts without it", { err });
    }

    if (context.length > 0 && !config.shadow) {
        process.stdout.write(
            SafeJSON.stringify({
                hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: context.join("\n\n") },
            })
        );
    }
} catch (err) {
    hookDiag("The SubagentStart hook failed; the subagent starts without its context", { err });
}
