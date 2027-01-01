import { loadSignal } from "@genesiscz/utils/process/child-scope";
import { REDIRECT_STATUSES } from "./redirect";
import { sensitiveHeaderKind } from "./sensitive-headers";

/** `init` without the headers that carry a credential: a browser drops them on a cross-origin redirect, a manual hop must too. */
function withoutCredentials(init: RequestInit | undefined): RequestInit | undefined {
    if (!init?.headers) {
        return init;
    }

    const headers = new Headers(init.headers);

    for (const name of [...headers.keys()]) {
        if (sensitiveHeaderKind(name) !== null) {
            headers.delete(name);
        }
    }

    return { ...init, headers };
}

/** Follow a bounded redirect chain, validating each destination before sending a request there. */
export async function fetchWithCheckedRedirects({
    url,
    init,
    validate,
    maxRedirects = 5,
}: {
    url: string;
    init?: RequestInit;
    validate: (url: string) => void;
    maxRedirects?: number;
}): Promise<{ response: Response; url: string }> {
    let current = url;
    let requestInit = init;
    for (let hop = 0; ; hop++) {
        validate(current);
        const response = await fetch(current, {
            ...requestInit,
            redirect: "manual",
            signal: loadSignal(requestInit?.signal),
        });
        if (!REDIRECT_STATUSES.has(response.status)) {
            return { response, url: response.url || current };
        }

        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location || hop >= maxRedirects) {
            throw new Error("The remote response has an invalid or excessive redirect chain");
        }

        const next = new URL(location, current);

        if (next.origin !== new URL(current).origin) {
            requestInit = withoutCredentials(requestInit);
        }

        current = next.href;
    }
}

/** Decode at most maxBytes, cancelling the response as soon as its bound is reached. */
export async function readResponseTextBounded(input: {
    response: Response;
    maxBytes: number;
    truncate?: boolean;
}): Promise<string> {
    return new TextDecoder().decode(await readResponseBytesBounded(input));
}

/** The bytes of a body, with the same bound: nothing past maxBytes is held. */
export async function readResponseBytesBounded({
    response,
    maxBytes,
    truncate = false,
}: {
    response: Response;
    maxBytes: number;
    truncate?: boolean;
}): Promise<Uint8Array> {
    if (!response.body) {
        return new Uint8Array();
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }

            const remaining = maxBytes - size;
            if (value.byteLength > remaining) {
                if (!truncate) {
                    throw new Error(`The remote response exceeds ${maxBytes} bytes`);
                }

                chunks.push(value.subarray(0, remaining));
                break;
            }

            chunks.push(value);
            size += value.byteLength;
            if (truncate && size === maxBytes) {
                break;
            }
        }
    } finally {
        // A failed cancel must neither replace the read's own error nor keep the lock.
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }

    return Buffer.concat(chunks);
}
