import { errorMessage } from "@genesiscz/utils/error-message";
import { APICallError, RetryError } from "ai";

const MAX = 200;
const STOPPED = new Set(["AbortError", "TimeoutError", "ResponseAborted"]);

/** Why a request brought nothing, as one short line that a person reads in the log of the AI runs. */
export function failureWords(error: unknown): string {
    if (RetryError.isInstance(error)) {
        return failureWords(error.lastError);
    }

    if (error instanceof Error && STOPPED.has(error.name)) {
        return "It was stopped before the answer came.";
    }

    const text = errorMessage(error).replace(/\s+/g, " ").trim().slice(0, MAX);
    return APICallError.isInstance(error) && error.statusCode !== undefined
        ? `The service answered ${error.statusCode}: ${text}`
        : text;
}
