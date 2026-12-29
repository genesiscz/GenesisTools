import type { XPageAnswer } from "@app/browser-extension/lib/x-tabs/protocol";
import type { Page } from "@app/chrome-devtools/lib/cdp";
import { logger } from "@genesiscz/utils/logger";
import { xPostUrl } from "@genesiscz/utils/x";

const { log } = logger.scoped("x-browser");
const CONVERSATION = /\/graphql\/[\w-]+\/(TweetDetail|TweetResultByRestId)\b/;
export const SIGNED_IN = "/(?:^|; )twid=/.test(document.cookie)";
const SCROLL_DOWN = "window.scrollTo(0, document.documentElement.scrollHeight)";

/**
 * A browser tab that shows one X post. The page signs and sends its requests itself; we only hear what comes back, and
 * no cookie or token leaves the browser.
 */
export interface StatusPage {
    /** Hears what X's page gets from now on. The returned function stops it. */
    onAnswer(listener: (answer: XPageAnswer) => void): () => void;
    open(postId: string): Promise<void>;
    scroll(): Promise<void>;
    signedIn(): Promise<boolean>;
}

/** What is needed of a tab that is reached over the DevTools protocol, so a test can play one. */
export type DevToolsTab = Pick<Page, "on" | "off" | "navigate" | "evaluate" | "responseBody">;

export function devToolsPage(tab: DevToolsTab): StatusPage {
    return {
        onAnswer(listener) {
            const pending = new Map<string, Omit<XPageAnswer, "body">>();

            const hear = (method: string, params: Record<string, unknown>): void => {
                const id = String(params.requestId);

                if (method === "Network.responseReceived") {
                    const { url, status, headers } = Object(params.response);
                    const name = CONVERSATION.exec(String(url))?.[1];
                    const reset = Number(new Headers(headers).get("x-rate-limit-reset")) * 1000;

                    if (name) {
                        const answer = { name, status: Number(status), resetAt: reset > 0 ? reset : null };

                        // A refusal is complete with its headers, and its body may never come.
                        if (answer.status === 429) {
                            listener({ ...answer, body: "" });
                        } else {
                            pending.set(id, answer);
                        }
                    }
                }

                const answer = pending.get(id);

                if (method === "Network.loadingFinished" && answer) {
                    pending.delete(id);
                    void tab
                        .responseBody(id)
                        .then(({ body = "", base64Encoded }) =>
                            listener({
                                ...answer,
                                body: base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body,
                            })
                        )
                        .catch((error: unknown) => {
                            log.debug({ error, name: answer.name }, "an answer of the page could not be loaded");
                            listener({ ...answer, body: "" });
                        });
                }
            };

            tab.on(hear);
            return () => tab.off(hear);
        },
        open: async (postId) => {
            await tab.navigate(xPostUrl(postId));
        },
        scroll: async () => {
            await tab.evaluate(SCROLL_DOWN);
        },
        signedIn: async () => (await tab.evaluate(SIGNED_IN)) === true,
    };
}
