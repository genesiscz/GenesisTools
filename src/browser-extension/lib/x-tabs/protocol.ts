/**
 * The words between the extension and its native host for reading X in background tabs. The extension opens one port
 * for this and keeps it; the host passes requests of the terminal down and answers of X's page up.
 *
 * It is made to be weak: a tab is opened by the id of a post and by nothing else, so whoever reaches the host's socket
 * can read X posts as the user, and no other page.
 */

/** What the user grants in the extension's options. Nothing here runs before that. */
export const X_ORIGIN = "https://x.com/*";
/** The first message on the port. It is no `HostCommand`: the port stays open and carries many requests. */
export const X_SERVE = "x.serve";
/** Tabs for all readers of this computer together: they are in the user's own window. */
export const X_TABS_AT_ONCE = 6;
/** Below the host's cap for one message from the extension. X's largest answers are about 1 MB. */
export const X_ANSWER_MAX_CHARS = 1_000_000;

export type XTabRequest =
    | { op: "open"; post: string }
    | { op: "scroll"; tab: number }
    | { op: "signedIn"; tab: number }
    | { op: "close"; tab: number };

/** The host asks; the extension answers with the same id. */
export type XTabAsk = XTabRequest & { id: number };

/** What X's page got from its own request. Status 429 with `resetAt` is X's refusal. */
export interface XPageAnswer {
    /** X's name of the query, such as TweetDetail. */
    name: string;
    status: number;
    /** When X takes requests again, in ms, when it said so. */
    resetAt: number | null;
    body: string;
}

export type XTabMessage =
    | { id: number; ok: true; data: number | boolean | null }
    | { id: number; ok: false; error: string }
    | ({ event: "answer"; tab: number } & XPageAnswer);

export function isPostId(value: unknown): value is string {
    return typeof value === "string" && /^\d{1,20}$/.test(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTab(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function isXTabAsk(value: unknown): value is XTabAsk {
    if (!isObject(value) || !isTab(value.id)) {
        return false;
    }

    return value.op === "open"
        ? isPostId(value.post)
        : (value.op === "scroll" || value.op === "signedIn" || value.op === "close") && isTab(value.tab);
}

export function isXTabMessage(value: unknown): value is XTabMessage {
    if (!isObject(value)) {
        return false;
    }

    if (value.event === "answer") {
        return (
            isTab(value.tab) &&
            typeof value.name === "string" &&
            typeof value.status === "number" &&
            (value.resetAt === null || typeof value.resetAt === "number") &&
            typeof value.body === "string"
        );
    }

    return isTab(value.id) && (value.ok === true || (value.ok === false && typeof value.error === "string"));
}
