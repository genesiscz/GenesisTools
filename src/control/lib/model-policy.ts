import type { ResolvedTarget } from "@genesiscz/utils/ai/core/types";
import type { EvaluationOptions, Evaluator } from "@genesiscz/utils/ai/evaluation/service";
import { DEFAULT_CONTROL_MODELS, loadJevSettings } from "@genesiscz/utils/ai/evaluation/settings";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";

const subscriptions = toolCommand("control config set", "control.models", "subscriptions");
const enableApi = toolCommand("control config set", "control.models", "all");

export async function requireControlModels() {
    const mode = (await loadJevSettings()).control?.models ?? DEFAULT_CONTROL_MODELS;
    if (mode === "off") {
        throw new Error(
            `Computer-use models are off. Use exact actions, or run ${subscriptions} for subscriptions and on-device Apple. ` +
                `To also allow API charges, run ${enableApi}.`
        );
    }
    return mode;
}

function blocked(reason: string) {
    return new Error(
        `${reason} Computer use allows only subscription accounts by default. ` +
            `Choose a subscription model or explicitly allow API charges with ${enableApi}. ` +
            `Restore the default with ${subscriptions}.`
    );
}

// Both Jev evaluators resolve their own API keys outside the AI account resolver.
export async function requireControlJev() {
    if ((await requireControlModels()) !== "all") {
        throw blocked("Jev uses an API key for TypeSafe or Vercel.");
    }
}

export const evaluateControl: Evaluator = async (call) => {
    await requireControlJev();
    const { evaluateRequest } = await import("@genesiscz/utils/ai/evaluation/service");
    return evaluateRequest(call);
};

export async function createControlEvaluator(options: EvaluationOptions): Promise<Evaluator> {
    const { createEvaluator, lazyEvaluator } = await import("@genesiscz/utils/ai/evaluation/service");
    const get = lazyEvaluator(() => createEvaluator(options));
    // Keep credentials lazy, and never cache a denial. A long-lived controller
    // must pick up both enabling and disabling API access.
    return async (call) => {
        await requireControlJev();
        const evaluate = await get();
        return evaluate(call);
    };
}

function checkSubscription(target: ResolvedTarget, mode: Awaited<ReturnType<typeof requireControlModels>>) {
    if (mode !== "all" && (target.plugin.kind !== "subscription" || target.account.billing.mode !== "subscription")) {
        throw blocked(`The resolved ${target.plugin.id} account is not a subscription.`);
    }
}

/** Resolve aliases, explicit accounts, proxies and bare names before touching credentials. */
export async function controlChatAccount(model: string) {
    const mode = await requireControlModels();
    const { AiConfigStore } = await import("@genesiscz/utils/ai/config/AiConfigStore");
    const { resolveModelTarget, ModelResolutionError } = await import("@genesiscz/utils/ai/core/resolve");
    const store = await AiConfigStore.readOnly();
    const target = await resolveModelTarget(model, { app: "control", store }).catch((error: unknown) => {
        if (mode === "subscriptions" && error instanceof ModelResolutionError) {
            // Even a fresh installation with no account configured must tell the user
            // that adding an API key alone won't enable it for computer use.
            throw blocked(error.message);
        }
        throw error;
    });
    checkSubscription(target, mode);
    return target;
}

/** Bind exactly the account we checked. A second resolution could choose a different default. */
export async function controlChatTarget(model: string, signal: AbortSignal) {
    const target = await controlChatAccount(model);
    const { resolveCallTarget } = await import("@genesiscz/utils/ai/core/call");
    signal.throwIfAborted();
    const binding = await target.plugin.bind({ account: target.account });
    try {
        signal.throwIfAborted();
        const call = await resolveCallTarget({ model: { ...target, binding }, app: "control" });
        return {
            ...call,
            dispose: () => binding.dispose?.(),
            checkAccess: async () => checkSubscription(target, await requireControlModels()),
        };
    } catch (error) {
        binding.dispose?.();
        throw error;
    }
}
