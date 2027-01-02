import { resolveCredential } from "../credentials";
import type { BindContext, ProviderBinding, ProviderPlugin } from "../plugin-types";

/**
 * Modal rents GPUs. Its key is a proxy token, "<wk-id>.<ws-secret>". It has no capability, so a pick of "any voice" never
 * finds a GPU: only `openGpu` of `utils/ai/gpu` reaches one.
 */
export const modalPlugin: ProviderPlugin = {
    id: "modal",
    kind: "api-key",
    capabilities: new Set(),
    credential: { fields: ["apiKey"], envKeys: ["MODAL_PROXY_TOKEN"], required: ["apiKey"] },

    async bind(ctx: BindContext): Promise<ProviderBinding> {
        await resolveCredential(ctx.account, this.credential);

        return {
            accountId: ctx.account.id,
            providerId: "modal",
            billed: true,

            language(modelId: string): never {
                throw new Error(`modal has no chat models (asked for "${modelId}"). It rents GPUs.`);
            },
        };
    },
};
