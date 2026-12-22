#!/usr/bin/env bun
import { env } from "@genesiscz/utils/env";
import { diffFor, loadHooksConfig, megabytes } from "../lib/hooks/config";
import { capturePre, captureStart, preStatus } from "../lib/hooks/diff/capture";
import { logDecision, setDiagLogPath, setMaxLogBytes } from "../lib/hooks/log";
import { isDiffedTool, normalizeEvent, parseHookPayload } from "../lib/hooks/payload";

if (env.agents.areHooksDisabled()) {
    process.exit(0);
}

const config = loadHooksConfig();

setDiagLogPath(config.logPath);
setMaxLogBytes(megabytes(config.maxLogMB));

const payload = parseHookPayload(await Bun.stdin.text());

if (!payload || normalizeEvent(payload.event) !== "pretooluse" || !isDiffedTool(payload.tool)) {
    process.exit(0);
}

// Resolved per harness, so a harness that cannot SHOW a diff never pays for the capture
// either: no `git status`, no tar, no copies, nothing to sweep in the post phase.
const diff = diffFor(config, payload.harness);

if (!diff.enabled) {
    process.exit(0);
}

// The status reads come first and may be async (an RPC, a shadow run); the capture itself stays synchronous.
const start = captureStart(payload, diff);
const status = await preStatus(payload, diff, start);
const result = capturePre(payload, diff, { start, status });

logDecision(
    {
        at: new Date().toISOString(),
        phase: "pre",
        harness: payload.harness,
        session: payload.sessionId,
        toolUseId: payload.toolUseId,
        decision: "stamped",
        reason: "captured the before state of dirty files",
        roots: result.roots,
        captured: result.captured,
        named: result.named,
        skipped: result.skipped,
    },
    config.logPath
);
