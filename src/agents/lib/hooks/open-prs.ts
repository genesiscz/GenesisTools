import { commandTokenIndex, commandWord, scanShell, splitPipeline, tokenize } from "@genesiscz/utils/shell/scan";
import { type HookPayload, toolOutputText } from "./payload";
import type { OpenPrsConfig } from "./sections/open-prs";

/**
 * `gh`'s and `glab`'s own words for "one exists already", with the URL they print under them: that request is old and is
 * not opened again. Only that URL: another create of the same call may have made a new one.
 */
const OLD_REQUEST = /already exists(?:[^\n]*:[ \t]*\r?\n[ \t]*https:\/\/\S+|[^\n]*)/gi;
const REQUEST_URL = /https:\/\/[^\s"'<>)\]]+?\/(?:pull|-\/merge_requests)\/\d+(?![\w/-])/g;

/**
 * Whether the command runs `gh pr create` or `glab mr create` (or `new`). The same words inside an argument, a comment
 * or a heredoc that is data make nothing.
 */
function createsRequest(command: string): boolean {
    return scanShell(command).units.some((unit) =>
        unit.some((statement) =>
            splitPipeline(statement).some((element) => {
                // A subshell's or a group's bracket is glued to the first and the last word.
                const tokens = tokenize(element).map((token) => ({
                    ...token,
                    text: token.text.replace(/^[({]+|[)}]+$/g, ""),
                }));
                const at = commandTokenIndex(tokens, command);

                if (at < 0) {
                    return false;
                }

                const program = commandWord(tokens[at].text);
                const noun = tokens[at + 1]?.text;
                const verb = tokens[at + 2]?.text;

                return (
                    ((program === "gh" && noun === "pr") || (program === "glab" && noun === "mr")) &&
                    (verb === "create" || verb === "new")
                );
            })
        )
    );
}

/** The requests a shell call created, by its command and its output; empty for a call that only names some. */
export function createdRequestUrls(command: string, output: string): string[] {
    if (!createsRequest(command)) {
        return [];
    }

    return [...new Set(output.replace(OLD_REQUEST, "").match(REQUEST_URL) ?? [])];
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
