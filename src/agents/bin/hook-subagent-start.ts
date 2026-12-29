#!/usr/bin/env bun
// Claude Code's `SubagentStart` hook: one line of context that tells a new subagent to edit with `genesis_replace`
// (`replaceNudge` in the hooks config). It never fails a start: every error is logged and the hook stays silent.
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { loadHooksConfig, megabytes } from "../lib/hooks/config";
import { hookDiag, setDiagLogPath, setMaxLogBytes } from "../lib/hooks/log";
import { normalizeEvent, parseHookPayload } from "../lib/hooks/payload";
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

    if (payload && normalizeEvent(payload.event) === "subagentstart" && nudgesAnySubagent(config.replaceNudge)) {
        let server: ReplaceNudgeFacts["server"] = "unreadable";

        try {
            server = isReplaceServerConfigured(payload.cwd) ? "configured" : "absent";
        } catch (err) {
            hookDiag("Could not read the MCP configuration; no edit nudge", { err });
        }

        const verdict = decideReplaceNudge({
            caller: payload.caller,
            settings: config.replaceNudge,
            agentType: payload.agentType,
            agentTools: readAgentTools(payload.agentType, payload.cwd),
            server,
        });

        if (verdict.speak) {
            process.stdout.write(
                SafeJSON.stringify({
                    hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: verdict.text },
                })
            );
        }
    }
} catch (err) {
    hookDiag("The SubagentStart hook failed; the subagent starts without the edit nudge", { err });
}
