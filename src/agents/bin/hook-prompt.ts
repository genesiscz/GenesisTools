#!/usr/bin/env bun
import { decisionHooksWanted } from "@app/question/lib/decisions/hook-config";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { loadHooksConfig, megabytes } from "../lib/hooks/config";
import { hookDiag, logDecision, setDiagLogPath, setMaxLogBytes } from "../lib/hooks/log";
import { type PromptOrders, promptOrders } from "../lib/hooks/orders";
import { normalizeEvent, parseHookPayload } from "../lib/hooks/payload";
import { readHookState, safeSessionId, updateHookState } from "../lib/hooks/state";

if (env.agents.areHooksDisabled()) {
    process.exit(0);
}

const config = loadHooksConfig();

setDiagLogPath(config.logPath);
setMaxLogBytes(megabytes(config.maxLogMB));

const payload = parseHookPayload(await Bun.stdin.text());

if (!payload || normalizeEvent(payload.event) !== "userpromptsubmit") {
    process.exit(0);
}

/** Resolves once stdout took the bytes, so a failed write puts the answers back instead of losing them. */
function writeStdout(text: string): Promise<void> {
    return new Promise((resolve, reject) => {
        process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
    });
}

const session = safeSessionId(payload.sessionId);
let orders: PromptOrders = { text: null, told: null };

if (session && !payload.agentId && (config.orders.deliver || config.orders.detect)) {
    try {
        orders = promptOrders(config.orders, {
            sessionId: session,
            cwd: payload.cwd,
            told: readHookState(session).orders.told,
            prompt: payload.prompt ?? "",
        });
    } catch (err) {
        hookDiag("The standing orders could not be read; the prompt goes on without them", { err });
    }
}

if (session && orders.text) {
    logDecision(
        {
            at: new Date().toISOString(),
            phase: "orders",
            harness: payload.harness,
            session,
            decision: config.shadow ? "shadow" : orders.told ? "delivered" : "hint",
            reason: orders.text.slice(0, 400),
        },
        config.logPath
    );
}

const ordersText = config.shadow ? null : orders.text;
let written = false;

/** One hook prints one JSON object, so the orders ride in the answers' context when both have something to say. */
async function emit(context: string | null): Promise<void> {
    const text = [ordersText, context].filter(Boolean).join("\n\n");

    if (text) {
        await writeStdout(
            SafeJSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } })
        );
    }

    written = true;
}

// The decision hub's module graph loads only when the hub is on: the orders alone need none of it.
if (decisionHooksWanted(config)) {
    try {
        const { decisionFiles } = await import("@app/question/lib/decisions/read");
        const { runDecisionInject } = await import("../lib/hooks/decisions");

        await runDecisionInject(payload, config.decisions, {
            log: decisionFiles(),
            emit: (output) => emit(output.hookSpecificOutput.additionalContext),
        });
    } catch (err) {
        // A prompt hook that throws blocks the user's prompt; the answers stay queued instead.
        hookDiag("The decision prompt hook failed; the answers stay queued", { err });
    }
}

try {
    if (!written) {
        await emit(null);
    }

    if (session && orders.told && !config.shadow) {
        const { told } = orders;
        await updateHookState(session, (state) => {
            state.orders.told = told;
        });
    }
} catch (err) {
    hookDiag("The standing orders were not delivered; the next prompt tries again", { err });
}
