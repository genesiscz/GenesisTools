import type { SpeechRequest, TTSOptions } from "@genesiscz/utils/ai/types";
import { APICallError } from "ai";

/** One request as an engine is about to send it. */
export interface SpeechAsk extends Pick<SpeechRequest, "model" | "characters">, Pick<TTSOptions, "onRequest"> {
    /** What must be there before it goes out: the key, which a person may have to allow. It is no part of the time. */
    before(): Promise<unknown>;
}

/** What the service says about its own bill, filled in while the answer is read. */
export type SpeechBill = Pick<SpeechRequest, "credits">;

/**
 * Our own words only, for every voice service: a status says enough. The text of an error can hold the answer of the
 * service, which may repeat a part of the key, and the usage log keeps its rows for good. The caller gets the error.
 */
function reasonOf(error: unknown): string {
    if (APICallError.isInstance(error) && error.statusCode !== undefined) {
        return `The service answered ${error.statusCode}.`;
    }

    return "The request failed, and the service named no status.";
}

function clock({ model, characters, onRequest }: SpeechAsk) {
    const startedAt = performance.now();

    return (bill: SpeechBill, failed?: string) =>
        onRequest?.({
            model,
            characters,
            ...bill,
            ms: Math.round(performance.now() - startedAt),
            ...(failed === undefined ? {} : { failed }),
        });
}

/** Sends one request and tells the caller about it, whatever comes back. */
export async function toldRequest<T>(ask: SpeechAsk, send: (bill: SpeechBill) => Promise<T>): Promise<T> {
    await ask.before();
    const tell = clock(ask);
    const bill: SpeechBill = {};
    let result: T;

    try {
        result = await send(bill);
    } catch (error) {
        tell(bill, reasonOf(error));
        throw error;
    }

    tell(bill);
    return result;
}

/** The same for a stream. It is told at its end, also when the listener stops early: the service bills the whole text. */
export async function* toldStream(
    ask: SpeechAsk,
    send: (bill: SpeechBill) => AsyncIterable<Uint8Array>
): AsyncIterable<Uint8Array> {
    await ask.before();
    const tell = clock(ask);
    const bill: SpeechBill = {};
    let hasSound = false;
    let failed: string | undefined;

    try {
        for await (const chunk of send(bill)) {
            hasSound = true;
            yield chunk;
        }
    } catch (error) {
        failed = hasSound ? undefined : reasonOf(error);
        throw error;
    } finally {
        tell(bill, failed);
    }
}
