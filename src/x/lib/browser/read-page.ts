import type { Page } from "@app/chrome-devtools/lib/cdp";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    graphqlPosts,
    hasMoreReplies,
    mergeParts,
    replyCount,
    unavailableReason,
    XBusyError,
    type XDriverContext,
    XGoneError,
    XLoginNeededError,
    XNotReadyError,
    type XPart,
    type XRef,
    XRefusedError,
    xPostUrl,
} from "@genesiscz/utils/x";

const { log } = logger.scoped("x-browser");
const FIRST_ANSWER_MS = 25_000;
const NEXT_ANSWER_MS = 7_000;
/** A page of replies holds about 20, so this ends near 800 replies. */
const MOST_PAGES = 40;
const CONVERSATION = /\/graphql\/[\w-]+\/(TweetDetail|TweetResultByRestId)\b/;
const LOGIN_REASON = /protected|nsfw|loggedout|age|sensitive/i;
const SIGNED_IN = "/(?:^|; )twid=/.test(document.cookie)";
const SCROLL_DOWN = "window.scrollTo(0, document.documentElement.scrollHeight)";

/** What the reader needs of a CDP page, so a test can play one. */
export type StatusPage = Pick<Page, "on" | "off" | "navigate" | "evaluate" | "responseBody">;

export interface ReadPageOptions {
    ref: XRef;
    replies: number;
    ctx: Pick<XDriverContext, "spend" | "signal" | "now">;
    /** Set for a driver that reads as the signed-in user: what to say and do when the browser is not signed in. */
    signIn?: { message: string; fix: string };
    firstAnswerMs?: number;
    nextAnswerMs?: number;
}

/**
 * Collects the answers X's own page gets while it loads and scrolls. The page signs and sends its requests itself; we
 * only read what comes back, and no cookie or token leaves the browser.
 */
class Answers {
    part: XPart = { posts: [], allReplies: false };
    more = false;
    conversation = false;
    reason: string | null = null;
    refusal: XRefusedError | null = null;
    private readonly pending = new Map<string, string>();
    private wake: () => void = () => {};

    constructor(private readonly page: StatusPage) {}

    readonly listen = (method: string, params: Record<string, unknown>): void => {
        const id = String(params.requestId);

        if (method === "Network.responseReceived") {
            const { url, status, headers } = Object(params.response);
            const name = CONVERSATION.exec(String(url))?.[1];

            if (name && status === 429) {
                const reset = Number(new Headers(headers).get("x-rate-limit-reset")) * 1000;
                this.refusal = new XRefusedError("X refused the browser with HTTP 429", reset > 0 ? reset : null);
                this.wake();
            } else if (name) {
                this.pending.set(id, name);
            }
        }

        const name = this.pending.get(id);

        if (method === "Network.loadingFinished" && name) {
            this.pending.delete(id);
            void this.take(id, name);
        }
    };

    private async take(id: string, name: string): Promise<void> {
        try {
            const { body, base64Encoded } = await this.page.responseBody(id);
            const raw = base64Encoded ? Buffer.from(body ?? "", "base64").toString("utf8") : (body ?? "");
            const answer: unknown = SafeJSON.parse(raw, { strict: true });
            this.part = mergeParts(this.part, { posts: graphqlPosts(answer), allReplies: false });
            this.reason ??= unavailableReason(answer);

            // The page asks before it has its guest token too, and that answer holds nothing.
            if (name === "TweetDetail" && raw.includes("instructions")) {
                this.conversation = true;
                this.more = hasMoreReplies(answer);
            }
        } catch (error) {
            log.debug({ error, name }, "an answer of the page could not be read");
        } finally {
            this.wake();
        }
    }

    /** Resolves when `done()` holds after an answer, or at the deadline. */
    async until(done: () => boolean, ms: number, signal: AbortSignal): Promise<boolean> {
        const deadline = Date.now() + ms;

        while (!done()) {
            const left = deadline - Date.now();

            if (left <= 0) {
                return false;
            }

            await new Promise<void>((resolve, reject) => {
                const abort = () => finish(() => reject(signal.reason));
                const timer = setTimeout(() => finish(resolve), left);
                const finish = (settle: () => void) => {
                    clearTimeout(timer);
                    signal.removeEventListener("abort", abort);
                    this.wake = () => {};
                    settle();
                };
                this.wake = () => finish(resolve);
                signal.addEventListener("abort", abort, { once: true });

                if (signal.aborted) {
                    abort();
                }
            });
        }

        return true;
    }
}

/** Reads one post and its replies in a tab of a browser. */
export async function readStatusPage(page: StatusPage, options: ReadPageOptions): Promise<XPart> {
    const { ref, replies, ctx, signIn } = options;
    const answers = new Answers(page);
    const has = () => answers.part.posts.some((post) => post.id === ref.id);
    const count = () => replyCount(ref.id, answers.part.posts);
    let stopped: XPart["stopped"];
    ctx.spend();
    page.on(answers.listen);

    try {
        await page.navigate(xPostUrl(ref.id));
        await answers.until(
            () => answers.refusal !== null || (answers.conversation && has()) || (answers.reason !== null && !has()),
            options.firstAnswerMs ?? FIRST_ANSWER_MS,
            ctx.signal
        );
        const signedIn = (await page.evaluate(SIGNED_IN)) === true;

        if (signIn && !signedIn) {
            throw new XNotReadyError(signIn.message, signIn.fix);
        }

        if (!has()) {
            throw missingPost(answers, signedIn);
        }

        for (let round = 0; round < MOST_PAGES && answers.more && count() < replies; round++) {
            const before = answers.part.posts.length;

            try {
                ctx.spend();
            } catch (error) {
                if (error instanceof XBusyError) {
                    stopped = error;
                    break;
                }

                throw error;
            }

            await page.evaluate(SCROLL_DOWN);
            const grew = await answers.until(
                () => answers.refusal !== null || answers.part.posts.length > before || !answers.more,
                options.nextAnswerMs ?? NEXT_ANSWER_MS,
                ctx.signal
            );

            stopped = answers.refusal ?? undefined;

            if (!grew || stopped) {
                break;
            }
        }

        const reported = answers.part.posts.find((post) => post.id === ref.id)?.counts.replies ?? null;
        const all = answers.conversation && !answers.more && (signedIn || (reported !== null && count() >= reported));
        return { posts: answers.part.posts, allReplies: all && !stopped, ...(stopped ? { stopped } : {}) };
    } finally {
        page.off(answers.listen);
    }
}

function missingPost({ refusal, reason }: Answers, signedIn: boolean): Error {
    if (refusal) {
        return refusal;
    }

    if (reason && LOGIN_REASON.test(reason)) {
        return signedIn
            ? new XGoneError(`your account may not read this post (${reason})`)
            : new XLoginNeededError(`X shows this post only to a signed-in user (${reason})`);
    }

    return reason ? new XGoneError(`X has no such post (${reason})`) : new Error("the page of the post gave no post");
}
