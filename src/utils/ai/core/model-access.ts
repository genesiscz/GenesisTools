import type { AiConfigStore } from "../config/AiConfigStore";
import type { AutoAccountOptions, AutoCandidate } from "./auto-account";
import type { ResolvedTarget } from "./types";

/**
 * Which accounts a tool may spend on a model call: none, the owner's subscriptions, or API accounts too. The words a
 * person reads (which command changes it) belong to the tool that asks, so an error here carries a code.
 *
 * Config schemas import the names, so this module loads nothing else until a target is resolved.
 */
export const MODEL_ACCESS = ["off", "subscriptions", "all"] as const;
export type ModelAccess = (typeof MODEL_ACCESS)[number];
export const DEFAULT_MODEL_ACCESS: ModelAccess = "subscriptions";

export type ModelAccessCode = "off" | "not-subscription" | "no-account";

export class ModelAccessError extends Error {
    constructor(
        readonly code: ModelAccessCode,
        message: string,
        options?: ErrorOptions
    ) {
        super(message, options);
        this.name = "ModelAccessError";
    }
}

/** A subscription in both senses: the provider sells one, and this account is billed by it. */
export function isSubscriptionTarget({ plugin, account }: ResolvedTarget): boolean {
    return plugin.kind === "subscription" && account.billing.mode === "subscription";
}

function refuseOff(access: ModelAccess): void {
    if (access === "off") {
        throw new ModelAccessError("off", "Model calls are off.");
    }
}

/** Refuses a target the access does not allow. Pure, so a caller runs it before a credential is read and again before the call. */
export function checkModelAccess(target: ResolvedTarget, access: ModelAccess): void {
    refuseOff(access);

    if (access !== "all" && !isSubscriptionTarget(target)) {
        throw new ModelAccessError(
            "not-subscription",
            `The resolved ${target.plugin.id} account is not a subscription.`
        );
    }
}

export interface AllowedTargetOptions {
    access: ModelAccess;
    /** Tool name, for `defaults.app.<app>.<task>` overrides. */
    app: string;
    /** An account id. Absent: the model reference or the configured default names the account. */
    account?: string;
    /** A model id, or any model reference (an alias, `provider/model`, `@account/<id>:<model>`) without `account`. */
    model?: string;
    store?: AiConfigStore;
}

/**
 * The one target a call may use, resolved without reading a credential. An account that cannot be resolved is
 * `no-account`, with the resolver's own error as its cause.
 */
export async function resolveAllowedTarget(options: AllowedTargetOptions): Promise<ResolvedTarget> {
    const { access, app, account, model } = options;
    refuseOff(access);
    // lazy: a config schema imports MODEL_ACCESS, and the resolver loads every provider plugin.
    const { AiConfigStore } = await import("../config/AiConfigStore");
    const { ModelResolutionError, resolveModelTarget } = await import("./resolve");
    const store = options.store ?? (await AiConfigStore.readOnly());
    const ref = account ? `@account/${account}${model ? `:${model}` : ""}` : model;
    let target: ResolvedTarget;

    try {
        target = await resolveModelTarget(ref, { app, store });
    } catch (error) {
        if (error instanceof ModelResolutionError) {
            throw new ModelAccessError("no-account", error.message, { cause: error });
        }

        throw error;
    }

    checkModelAccess(target, access);
    return target;
}

/**
 * The subscription accounts `account: "auto"` may try, best first. An API account never enters this list, also with
 * access `all`: a person names the account that costs money.
 */
export async function allowedAutoAccounts(
    options: Pick<AllowedTargetOptions, "access" | "model" | "store"> & Pick<AutoAccountOptions, "snapshots">
): Promise<AutoCandidate[]> {
    refuseOff(options.access);
    // lazy: see resolveAllowedTarget.
    const { AiConfigStore } = await import("../config/AiConfigStore");
    const { autoAccountCandidates } = await import("./auto-account");
    const store = options.store ?? (await AiConfigStore.readOnly());
    const candidates = await autoAccountCandidates({
        store,
        ...(options.model ? { model: options.model } : {}),
        ...(options.snapshots ? { snapshots: options.snapshots } : {}),
    });
    const allowed = candidates.filter((candidate) => isSubscriptionTarget(candidate.target));

    if (allowed.length === 0) {
        throw new ModelAccessError("no-account", "No enabled subscription account can serve this call.");
    }

    return allowed;
}
