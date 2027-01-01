import { noChat } from "../../no-chat";
import type { BindContext, ProviderBinding, ProviderPlugin } from "../../plugin-types";
import { restVideoModel } from "../../rest-video-model";
import { HIGGSFIELD, HIGGSFIELD_CREDENTIAL, higgsfieldKey, higgsfieldMedia, higgsfieldVideo } from "./media";

export const higgsfieldPlugin: ProviderPlugin = {
    id: HIGGSFIELD,
    kind: "api-key",
    capabilities: new Set(["video"]),
    credential: HIGGSFIELD_CREDENTIAL,
    media: higgsfieldMedia,

    async bind(ctx: BindContext): Promise<ProviderBinding> {
        const apiKey = await higgsfieldKey(ctx);

        return {
            accountId: ctx.account.id,
            providerId: HIGGSFIELD,
            billed: true,
            language: noChat(HIGGSFIELD, "videos"),
            video: (modelId) => restVideoModel(higgsfieldVideo({ credentials: apiKey, transport: ctx.fetch }), modelId),
        };
    },
};
