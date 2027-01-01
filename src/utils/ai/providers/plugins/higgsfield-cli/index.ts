import { noChat } from "../../no-chat";
import type { BindContext, ProviderBinding, ProviderPlugin } from "../../plugin-types";
import { HIGGSFIELD_CLI, HIGGSFIELD_TOOL, higgsfieldCliMedia, higgsfieldCliModel, runHiggsfield } from "./model";

export const higgsfieldCliPlugin: ProviderPlugin = {
    id: HIGGSFIELD_CLI,
    kind: "subscription",
    capabilities: new Set(["video"]),
    credential: { fields: [], envKeys: [] },
    media: higgsfieldCliMedia(runHiggsfield),

    async bind(ctx: BindContext): Promise<ProviderBinding> {
        if (!Bun.which(HIGGSFIELD_TOOL)) {
            throw new Error(`The tool "${HIGGSFIELD_TOOL}" is not installed. Its page: github.com/higgsfield-ai/cli`);
        }

        return {
            accountId: ctx.account.id,
            providerId: HIGGSFIELD_CLI,
            billed: false,
            language: noChat(HIGGSFIELD_CLI, "videos"),
            video: (modelId) => higgsfieldCliModel(runHiggsfield, modelId),
        };
    },
};
