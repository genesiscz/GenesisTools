/** The one outside action that every tracker and code host has: a comment on the page that an item came from. */
import { errorMessage } from "@genesiscz/utils/error-message";
import { z } from "zod";
import type { OutsideAction } from "./types";

export const COMMENT = "comment";
/** What fits into the window that asks the owner, whole. A text that is cut there would be a yes to words he never saw. */
export const COMMENT_MAX = 16_000;

const commentSchema = z.strictObject({
    page: z.url({ protocol: /^https?$/ }),
    text: z
        .string()
        .max(COMMENT_MAX)
        .refine((text) => text.trim() !== "", "the text is empty"),
});
export type OutsideComment = z.output<typeof commentSchema>;

/** Nothing arrived, and it is known: the page is not one of this tool, or this Mac is not signed in. */
export class NotSent extends Error {}

/** A step before the request, such as a config file or a sign-in: whatever it throws, nothing arrived. */
export async function beforeSend<T>(step: () => T | Promise<T>): Promise<T> {
    try {
        return await step();
    } catch (error) {
        throw error instanceof NotSent ? error : new NotSent(errorMessage(error).split("\n")[0]);
    }
}

/** The send window can close during a step before the request. Nothing left then, so it can be tried again. */
export function stillOpen(signal: AbortSignal): void {
    if (signal.aborted) {
        throw new NotSent("the time to send it ran out before it left this Mac");
    }
}

/** The server took nothing: a 4xx. After a 408 or a 5xx nobody knows, so that error goes on as it is. */
function refused(error: unknown): error is Error {
    if (!(error instanceof Error)) {
        return false;
    }

    const status = "status" in error ? error.status : null;
    return error instanceof NotSent || (typeof status === "number" && status >= 400 && status < 500 && status !== 408);
}

/** `send` posts once, with no second try, and answers the address of the comment. */
export function commentAction<S>(
    send: (comment: OutsideComment, ctx: { settings: S; signal: AbortSignal }) => Promise<string>
): OutsideAction<OutsideComment, S> {
    return {
        title: "Send this comment to",
        payload: commentSchema,
        describe: ({ page, text }) => `${text}\n\nIt goes to ${page}`,
        async run(comment, ctx) {
            try {
                return { ok: true, ref: await send(comment, ctx) };
            } catch (error) {
                if (refused(error)) {
                    return { ok: false, error: error.message };
                }

                throw error;
            }
        },
    };
}
