import { randomUUID } from "node:crypto";
import type { SpeechRequest } from "@genesiscz/utils/ai/types";
import { logger } from "@genesiscz/utils/logger";

/** An account that nobody could name, as in every other row of the usage log. */
const UNKNOWN_ACCOUNT = "unknown";

export interface SpeechBooking {
    /** Goes into the options of a speech call. Each request gets its row at once, so a stop while it plays loses none. */
    onRequest(request: SpeechRequest): void;
    /** Ends when every row is written. It never fails: a lost row is no reason to lose the speech. */
    done(): Promise<void>;
}

/** One row in the usage log for each request that a speech call sent to a service. A voice of this Mac sends none. */
export function bookSpeech({
    app,
    provider,
    accountId = UNKNOWN_ACCOUNT,
    text,
}: {
    app: string;
    provider: string;
    accountId?: string;
    text: string;
}): SpeechBooking {
    const run = randomUUID();
    const rows: Array<Promise<void>> = [];
    const words = text.replace(/\s+/g, " ").trim();
    const about = `It says "${words.length > 80 ? `${words.slice(0, 80)}…` : words}".`;

    const book = async ({ model, characters, credits, ms, failed }: SpeechRequest): Promise<void> => {
        // At call time: most messages are spoken by this Mac, and they need neither the log nor the price list.
        const [{ recordUsage }, { speechListUsd }] = await Promise.all([
            import("@genesiscz/utils/ai/usage"),
            import("@genesiscz/utils/ai/catalog/media/speech-price"),
        ]);
        const usd = failed === undefined ? speechListUsd({ provider, model, characters }) : undefined;
        await recordUsage({
            app,
            accountId,
            provider,
            modelId: model,
            inputTokens: 0,
            outputTokens: 0,
            ...(usd === undefined ? {} : { costUsd: usd, costSource: "catalog" as const }),
            meta: {
                kind: "tts",
                use: "speech",
                run,
                about,
                characters,
                ...(credits === undefined ? {} : { credits }),
                ms,
                ...(failed === undefined ? {} : { failed }),
            },
        });
    };

    return {
        onRequest: (request) => {
            rows.push(
                book(request).catch((error) =>
                    logger.warn({ error, provider }, "speech: a paid request has no row in the usage log")
                )
            );
        },
        done: async () => {
            await Promise.all(rows);
        },
    };
}
