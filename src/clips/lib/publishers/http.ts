import { logger } from "@genesiscz/utils/logger";

const { log } = logger.scoped("clips-publish");

/**
 * What to do about a failure: `stop` ends this post, `resume` means that the same command goes on where it was,
 * `reconnect` needs a new login, `unknown` means that the site may have posted it.
 */
export type PublisherRemedy = "stop" | "resume" | "reconnect" | "unknown";

/** Its message is for a person and never holds an address, a token or a code, because those carry secrets. */
export class PublisherError extends Error {
    constructor(
        message: string,
        readonly remedy: PublisherRemedy,
        /** The site's own code. */
        readonly code: string | null = null
    ) {
        super(message);
        this.name = "PublisherError";
    }
}

/** The words that end every error of a login. A post keeps only its sentence, so its keys are found by them. */
export const SIGN_IN_AGAIN = "Sign in again";
export const asksForSignIn = (message: string | null) => signInWords(message) !== null;

/** "TikTok signed you out. Sign in again.", without what the terminal adds after it. */
export function signInWords(message: string | null): string | null {
    const at = message?.indexOf(SIGN_IN_AGAIN) ?? -1;
    return message && at >= 0 ? `${message.slice(0, at)}${SIGN_IN_AGAIN}.` : null;
}

export const signedOut = (site: string) => `${site} signed you out. ${SIGN_IN_AGAIN}.`;

/** What a site answers when a login is renewed. "invalid_grant": it ended the login itself, after a new password or a click of the person there. */
export function loginFault(site: string, error: string, why: string | undefined): PublisherError {
    // The site's sentence can hold an address or a code, so it goes to the log only, and the words here are the app's.
    log.warn({ site, error: withoutSecrets(error), why: why && withoutSecrets(why) }, "a login was not renewed");
    const known = LOGIN_FAULTS.get(error);
    const words = `${site} did not renew your login${known ? `: ${known}` : ""}. ${SIGN_IN_AGAIN}.`;
    return new PublisherError(
        error === "invalid_grant" ? signedOut(site) : words,
        "reconnect",
        /^[\w.-]{1,40}$/.test(error) ? error : null
    );
}

/** The faults that OAuth names (RFC 6749, 5.2). */
const LOGIN_FAULTS: ReadonlyMap<string, string> = new Map([
    ["invalid_client", "it does not know the app of this login"],
    ["unauthorized_client", "the app of this login may not do this"],
    ["invalid_scope", "it does not give the rights that the app asks for"],
    ["invalid_request", "it did not take the request"],
    ["unsupported_grant_type", "it did not take the request"],
]);

/** The site refused the access token; it is renewed once before anybody is asked to log in. */
export class TokenRefusedError extends PublisherError {
    constructor(site: string) {
        super(signedOut(site), "reconnect", "token-refused");
        this.name = "TokenRefusedError";
    }
}

/** A site's own sentence without its addresses, codes and anything as long as a token: Meta repeats a wrong token. */
export function withoutSecrets(text: string): string {
    return text
        .replace(/\bhttps?:\/\/\S+/gi, "...")
        .replace(/\b(code|token|access_token|refresh_token|client_secret|key)=[^\s&)]+/gi, "$1=...")
        .replace(/[\w.~+/=-]{40,}/g, "...")
        .slice(0, 300);
}

export interface PublisherRequest {
    /** Names the call in messages and logs instead of its address. */
    what: string;
    url: string;
    method?: "GET" | "POST" | "PUT";
    /** `manual`: a 3xx is an answer (Google says "go on" with 308). Nothing is followed either way. */
    redirect?: "manual";
    headers?: Record<string, string>;
    body?: string | URLSearchParams | Blob;
    signal: AbortSignal;
    timeoutMs?: number;
}

export interface PublisherResponse {
    status: number;
    text: string;
    header(name: string): string | null;
}

export type PublisherHttp = (request: PublisherRequest) => Promise<PublisherResponse>;

const TIMEOUT_MS = 60_000;

export const fetchPublisher: PublisherHttp = async ({
    what,
    url,
    method = "GET",
    headers,
    body,
    redirect,
    signal,
    timeoutMs = TIMEOUT_MS,
}) => {
    try {
        const response = await fetch(url, {
            method,
            headers,
            body,
            // A followed redirect would carry the token to another host.
            redirect: redirect ?? "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
        const text = await response.text();
        log.info({ what, status: response.status }, "publisher call");
        return { status: response.status, text, header: (name) => response.headers.get(name) };
    } catch (error) {
        signal.throwIfAborted();
        // The error itself may name the address, and the address may hold a token.
        log.warn({ what, name: error instanceof Error ? error.name : "unknown" }, "publisher call was cut");
        throw new PublisherError(`${what}: the connection was cut`, "resume", "network");
    }
};

/** A site may only send the file to its own hosts, whatever its answer says. */
export function checkedUploadUrl(value: string, allowed: (url: URL) => boolean): string {
    const url = URL.canParse(value) ? new URL(value) : null;

    if (!url || !allowed(url)) {
        throw new PublisherError("The site named an upload address that is not its own", "stop", "upload-host");
    }

    return value;
}
