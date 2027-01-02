import { resolveCredential } from "../../credentials";
import { noChat } from "../../no-chat";
import type { BindContext, ProviderBinding, ProviderPlugin } from "../../plugin-types";
import { restVideoModel } from "../../rest-video-model";
import { BYTEPLUS, byteplusMedia, byteplusVideo } from "./media";

export const byteplusPlugin: ProviderPlugin = {
    id: BYTEPLUS,
    kind: "api-key",
    capabilities: new Set(["video"]),
    credential: { fields: ["apiKey"], envKeys: ["ARK_API_KEY"], required: ["apiKey"] },
    media: byteplusMedia,

    async bind(ctx: BindContext): Promise<ProviderBinding> {
        const { apiKey } = await resolveCredential(ctx.account, this.credential);

        if (!apiKey) {
            throw new Error(`No API key resolved for ${BYTEPLUS}`);
        }

        return {
            accountId: ctx.account.id,
            providerId: BYTEPLUS,
            billed: true,
            language: noChat(BYTEPLUS, "videos"),
            video: (modelId) => restVideoModel(byteplusVideo({ apiKey, transport: ctx.fetch }), modelId),
        };
    },
};
