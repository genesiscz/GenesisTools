import { APICallError, RetryError } from "ai";

const STOPPED = new Set(["AbortError", "TimeoutError", "ResponseAborted"]);
const REFUSED_CREDENTIAL = "The service refused the credential of the account.";
const BY_STATUS: Record<number, string> = {
    401: REFUSED_CREDENTIAL,
    403: REFUSED_CREDENTIAL,
    408: "The service did not answer in time.",
    429: "The account reached a rate limit.",
};

/**
 * Why a request brought nothing, as one fixed sentence that a person reads in the log of the AI runs. The words of the
 * error are never part of it: a provider can quote the text that was sent, or the credential.
 */
export function failureWords(error: unknown): string {
    if (RetryError.isInstance(error)) {
        return failureWords(error.lastError);
    }

    if (error instanceof Error && STOPPED.has(error.name)) {
        return "It was stopped before the answer came.";
    }

    const status = APICallError.isInstance(error) ? error.statusCode : undefined;

    if (status === undefined) {
        return APICallError.isInstance(error)
            ? "The service was not reached."
            : "The call broke before an answer came.";
    }

    return BY_STATUS[status] ?? `The service ${status >= 500 ? "had an error" : "refused the request"} (${status}).`;
}
