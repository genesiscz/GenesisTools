#!/usr/bin/env bun
/**
 * The whole PreToolUse phase in ONE process: the guard verdict, then the before-state
 * capture. Measured 2026-09-20: two separate entrypoints cost 18.9 ms + 75.6 ms, and a bun
 * start plus this import graph is about 10 ms of that, paid twice for no reason.
 *
 * Order is load-bearing. The guard runs FIRST, and a denied command skips the capture
 * entirely: the command will not run, so there is nothing to diff, and capturing anyway is
 * what leaves an orphaned capture under /tmp for the collector to find later.
 */
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { diffFor, keepsCommand, loadHooksConfig, megabytes } from "../lib/hooks/config";
import { guardRules, logCustomRuleProblems } from "../lib/hooks/custom-rules";
import { capturePre, captureStart } from "../lib/hooks/diff/capture";
import { gitReads, prepareStatus, type StatusCall, statusEligible } from "../lib/hooks/diff/status/prepare";
import { evaluateGuard } from "../lib/hooks/guard";
import { settleGuardVerdict } from "../lib/hooks/guard-metrics";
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

const at = new Date().toISOString();
// Imports nothing unless `guard.customRules` names something. A module that fails is skipped and
// logged; the built-in rules still run.
const { rules, custom } = await guardRules(config);

logCustomRuleProblems(custom);

const verdict = evaluateGuard(payload, config, rules);

logDecision(
    {
        at,
        phase: "guard",
        harness: payload.harness,
        session: payload.sessionId,
        toolUseId: payload.toolUseId,
        decision: verdict?.outcome ?? "allow",
        reason: verdict ? verdict.tags.join(",") : "no rule matched",
        demoted: verdict?.demoted ?? [],
        shadow: config.shadow,
        // The command is what makes a shadow run replayable against the guard this replaces,
        // and it is also whatever the user typed, inline secrets included. `logCommands`
        // decides; the default records it only while shadowed.
        ...(keepsCommand(config) ? { command: payload.command } : {}),
    },
    config.logPath
);

const denied = verdict?.outcome === "block" && !config.shadow;

// Per harness, exactly as the post phase reads it. The shared `config.diff` captured for a
// harness whose diff is off (leaving dirty-file copies behind until GC) and skipped one whose
// override turns it on, so the post phase then found no capture.
const diff = diffFor(config, payload.harness);

if (!denied && diff.enabled) {
    // The status reads come first and may be async (an RPC, a shadow run); the capture itself stays synchronous.
    const start = captureStart(payload, diff);
    const statusCall: StatusCall = {
        harness: payload.harness,
        sessionId: payload.sessionId ?? "",
        toolUseId: payload.toolUseId ?? "",
        command: payload.command,
        dir: payload.cwd,
    };
    const need = start.readOnly ? "deletions" : "all";
    // A narrow call reads no status at all, so no status mode is prepared for it.
    const status =
        !start.scope && statusEligible(statusCall, { background: false, deferred: false })
            ? await prepareStatus({ phase: "pre", roots: start.roots, need, call: statusCall, config: diff.status })
            : gitReads(need);
    const capture = capturePre(payload, diff, { start, status });

    logDecision(
        {
            at,
            phase: "pre",
            harness: payload.harness,
            session: payload.sessionId,
            toolUseId: payload.toolUseId,
            decision: capture.roots.length > 0 || capture.named > 0 ? "stamped" : "skip",
            reason:
                capture.roots.length > 0 || capture.named > 0
                    ? "captured the before state of dirty files"
                    : "no git repository and no named path to capture",
            roots: capture.roots,
            captured: capture.captured,
            named: capture.named,
            skipped: capture.skipped,
        },
        config.logPath
    );
}

const shown = await settleGuardVerdict({ payload, verdict, config });

if (!shown) {
    process.exit(0);
}

if (shown.outcome === "block") {
    process.stdout.write(
        SafeJSON.stringify({
            hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: shown.message,
            },
        })
    );
    process.exit(0);
}

// `systemMessage` is the only field the USER sees; `additionalContext` is model-only.
process.stdout.write(
    SafeJSON.stringify({
        ...(shown.outcome === "warn" ? { systemMessage: shown.userMessage } : {}),
        hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: shown.message },
    })
);
