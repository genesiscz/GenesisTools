import type { XPageAnswer } from "@app/browser-extension/lib/x-tabs/protocol";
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
} from "@genesiscz/utils/x";
import type { StatusPage } from "./status-page";

const { log } = logger.scoped("x-browser");
const FIRST_ANSWER_MS = 25_000;
const NEXT_ANSWER_MS = 7_000;
/** A page of replies holds about 20, so this ends near 800 replies. */
const MOST_PAGES = 40;
const LOGIN_REASON = /protected|nsfw|loggedout|age|sensitive/i;

export interface ReadPageOptions {
    ref: XRef;
    replies: number;
    ctx: Pick<XDriverContext, "spend" | "signal" | "now">;
    /** Set for a driver that reads as the signed-in user: what to say and do when the browser is not signed in. */
    signIn?: { message: string; fix: string };
    firstAnswerMs?: number;
    nextAnswerMs?: number;
}

/** What X's own page got so far, while it loads and scrolls. */
class Answers {
    part: XPart = { posts: [], allReplies: false };
    more = false;
    conversation = false;
    reason: string | null = null;
    refusal: XRefusedError | null = null;
    private wake: () => void = () => {};

    readonly take = ({ name, status, resetAt, body }: XPageAnswer): void => {
        try {
            if (status === 429) {
                this.refusal = new XRefusedError("X refused the browser with HTTP 429", resetAt);
                return;
            }

            const answer: unknown = SafeJSON.parse(body, { strict: true });
            this.part = mergeParts(this.part, { posts: graphqlPosts(answer), allReplies: false });
            this.reason ??= unavailableReason(answer);

            // The page asks before it has its guest token too, and that answer holds nothing.
            if (name === "TweetDetail" && body.includes("instructions")) {
                this.conversation = true;
                this.more = hasMoreReplies(answer);
            }
        } catch (error) {
            log.debug({ error, name }, "an answer of the page could not be read");
        } finally {
            this.wake();
        }
    };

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
    const answers = new Answers();
    const has = () => answers.part.posts.some((post) => post.id === ref.id);
    const count = () => replyCount(ref.id, answers.part.posts);
    let stopped: XPart["stopped"];
    ctx.spend();
    const off = page.onAnswer(answers.take);

    try {
        await page.open(ref.id);
        await answers.until(
            () => answers.refusal !== null || (answers.conversation && has()) || (answers.reason !== null && !has()),
            options.firstAnswerMs ?? FIRST_ANSWER_MS,
            ctx.signal
        );
        const signedIn = await page.signedIn();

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

            await page.scroll();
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
        off();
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
