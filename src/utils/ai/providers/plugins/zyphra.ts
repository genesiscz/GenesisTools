import { ZYPHRA_MEDIA } from "../../catalog/media/zyphra";
import { resolveCredential } from "../credentials";
import type { BindContext, ProviderBinding, ProviderPlugin } from "../plugin-types";
import { toSpeechModel } from "../speech-adapter";
import { AIZyphraTextToSpeechProvider } from "../zyphra/AIZyphraTextToSpeechProvider";
import { ZYPHRA_PROVIDER_ID } from "../zyphra/ZyphraClient";

/** Zyphra: speech only, with ZONOS3-Small. */
export const zyphraPlugin: ProviderPlugin = {
    id: ZYPHRA_PROVIDER_ID,
    kind: "api-key",
    capabilities: new Set(["tts"]),
    credential: { fields: ["apiKey"], envKeys: ["ZYPHRA_API_KEY"], required: ["apiKey"] },
    media: { offers: ZYPHRA_MEDIA, repeat: { how: "ask" } },

    async bind(ctx: BindContext): Promise<ProviderBinding> {
        const { apiKey } = await resolveCredential(ctx.account, this.credential);

        if (!apiKey) {
            throw new Error(`No API key resolved for ${ZYPHRA_PROVIDER_ID}`);
        }

        return {
            accountId: ctx.account.id,
            providerId: ZYPHRA_PROVIDER_ID,
            billed: true,

            language(modelId: string): never {
                throw new Error(`zyphra has no chat models (asked for "${modelId}"). It serves text-to-speech only.`);
            },

            speech: (modelId: string) =>
                toSpeechModel({
                    provider: new AIZyphraTextToSpeechProvider({ apiKey, modelId }),
                    providerId: ZYPHRA_PROVIDER_ID,
                    modelId,
                }),
        };
    },
};
