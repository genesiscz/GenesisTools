import { isTransportError } from "@genesiscz/utils/net/transport-codes";

export { isTransportError };

export class HttpError extends Error {
    readonly status: number;
    readonly statusText: string;
    readonly url: string;
    readonly body?: string;

    constructor({ status, statusText, url, body }: { status: number; statusText: string; url: string; body?: string }) {
        super(`${status} ${statusText}: ${url}${body ? ` — ${body.slice(0, 200)}` : ""}`);
        this.name = "HttpError";
        this.status = status;
        this.statusText = statusText;
        this.url = url;
        this.body = body;
    }
}

/** Statuses worth a second attempt: request timeout, throttling, and server-side faults. */
export function isRetryableHttpStatus(status: number): boolean {
    return status === 408 || status === 429 || (status >= 500 && status < 600);
}

/**
 * Retry retryable HTTP statuses and transport failures only. A TypeError from
 * our own code is a bug, and retrying it three times just hides it.
 */
export function isRetryableError(error: unknown): boolean {
    if (error instanceof HttpError) {
        return isRetryableHttpStatus(error.status);
    }

    if (!(error instanceof Error) || error.name === "AbortError") {
        return false;
    }

    return isTransportError(error);
}

export function errorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }

    if (typeof error === "object" && error !== null && "message" in error) {
        return String((error as { message: unknown }).message);
    }

    return String(error);
}
