import { type HookPayload, toolOutputText } from "./payload";
import type { OpenPrsConfig } from "./sections/open-prs";

/** The commands that make a request, each followed by its URL on stdout: `gh pr create`, `glab mr create`. */
const CREATES = /(?:^|[\s;&|(])(?:gh\s+pr|glab\s+mr)\s+(?:create|new)\b/;
/** Its own words for "one exists already": the URL is an old request, which is not opened again. */
const EXISTS = /already exists/i;
const REQUEST_URL = /https:\/\/[^\s"'<>)\]]+?\/(?:pull|-\/merge_requests)\/\d+(?![\w/-])/g;

/** The requests a shell call created, by its command and its output; empty for a call that only names some. */
export function createdRequestUrls(command: string, output: string): string[] {
    if (!CREATES.test(command) || EXISTS.test(output)) {
        return [];
    }

    return [...new Set(output.match(REQUEST_URL) ?? [])];
}

/** The `open` call for one URL: `-g` leaves the focus where it is. */
export function openArgs(url: string, app: string): string[] {
    return ["open", "-g", ...(app ? ["-a", app] : []), url];
}

export interface OpenRequestsDeps {
    /** Marks URLs as opened in this session, and answers the ones that were not yet. */
    claim(session: string, urls: string[]): Promise<string[]>;
    run(args: string[]): void;
    platform: NodeJS.Platform;
}

/** Opens what the call created. Answers the URLs it opened; nothing on a system without `open`. */
export async function openCreatedRequests(
    payload: Pick<HookPayload, "command" | "toolResponse" | "sessionId">,
    config: OpenPrsConfig,
    deps: OpenRequestsDeps
): Promise<string[]> {
    if (!config.enabled || deps.platform !== "darwin" || !payload.sessionId) {
        return [];
    }

    const urls = createdRequestUrls(payload.command, toolOutputText(payload));
    const fresh = urls.length > 0 ? await deps.claim(payload.sessionId, urls) : [];

    for (const url of fresh) {
        deps.run(openArgs(url, config.app));
    }

    return fresh;
}
