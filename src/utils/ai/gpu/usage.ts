import { agentHere } from "@genesiscz/utils/cli/person";
import { logger } from "@genesiscz/utils/logger";
import type { GpuModelId } from "./models";

/** One row of `tools ai usage` for a wake or a request. The price is our count of the seconds, so it is an estimate. */
export async function bookGpu({
    app = "ai-gpu",
    account,
    company,
    model,
    use,
    seconds,
    usd,
    failed,
}: {
    app?: string;
    account: string;
    company: string;
    model: GpuModelId;
    use: "wake" | "speech";
    seconds: number;
    usd: number;
    failed?: string;
}): Promise<void> {
    try {
        const { recordUsage } = await import("@genesiscz/utils/ai/usage");
        const agent = agentHere();
        await recordUsage({
            app,
            accountId: account,
            provider: company,
            modelId: model,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: usd,
            costSource: "estimate",
            meta: {
                kind: "gpu",
                use,
                seconds,
                ...(agent ? { agent } : {}),
                ...(failed ? { failed } : {}),
            },
        });
    } catch (error) {
        logger.warn({ error, model, use }, "[gpu] a paid start or request has no row in the usage log");
    }
}
