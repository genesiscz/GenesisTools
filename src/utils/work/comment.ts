/**
 * A comment that names the worker who holds the item reaches that worker. The comment is written first, then the
 * message goes to the live session, then a `delivered` change keeps the receipt (key `work-mention:<item>:<seq>`).
 * A mention of anybody else is data on the comment only. A repeat of the same comment never sends it again.
 */
import type { Database } from "bun:sqlite";
import { okReply, type Reply } from "@genesiscz/utils/output/reply";
import { actorLabel } from "./changes";
import { MENTION_KEY_PREFIX, mentionsIn, namesWorker } from "./mentions";
import type { Actor, WorkerStamp } from "./model/item";
import type { DeliveryReceipt } from "./ports";
import { holderOf } from "./read";
import { envOf, type WorkContext, type WriteData, write } from "./service";

export interface CommentInput {
    ref: string;
    text: string;
    /** People to mention beside the ones the text names with "@". */
    mentions?: string[];
    request?: string;
    dryRun?: boolean;
}

export interface CommentData extends WriteData {
    /** The holder of the item the comment named, and what the delivery did; absent when it named no holder. */
    told?: { worker: WorkerStamp; receipt: DeliveryReceipt; key: string };
}

export function mentionMessage(input: { ref: string; title: string; who: string; text: string }): string {
    return [
        `${input.who} mentioned you on ${input.ref} "${input.title}":`,
        input.text,
        `Read the item and its log (work show ${input.ref}) before you go on.`,
    ].join("\n");
}

function deliveredBefore(db: Database, item: string, key: string): boolean {
    return (
        db
            .query<{ one: number }, [string, string]>(
                "SELECT 1 AS one FROM changes WHERE item = ? AND kind = 'delivered' AND json_extract(payload, '$.key') = ? LIMIT 1"
            )
            .get(item, key) !== null
    );
}

function isSelf(worker: WorkerStamp, actor: Actor): boolean {
    return worker.sessionId !== null && worker.sessionId === actor.sessionId;
}

export async function commentAndTell(ctx: WorkContext, input: CommentInput): Promise<Reply<CommentData>> {
    const mentions = mentionsIn(input.text, input.mentions);
    const written = await write(
        ctx,
        { verb: "comment", ref: input.ref, text: input.text, ...(mentions.length > 0 ? { mentions } : {}) },
        {
            ...(input.request !== undefined ? { request: input.request } : {}),
            ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
        }
    );

    if (!written.ok || input.dryRun === true || mentions.length === 0) {
        return written;
    }

    const item = written.data.items[0];
    const seq = written.data.changes.at(-1);
    const worker = item !== undefined ? holderOf(ctx.db, item.id) : null;

    if (item === undefined || seq === undefined || worker === null || !namesWorker(mentions, worker)) {
        return written;
    }

    const env = await envOf(ctx);
    const key = `${MENTION_KEY_PREFIX}${item.id}:${seq}`;

    if (isSelf(worker, env.actor) || deliveredBefore(ctx.db, item.id, key)) {
        return written;
    }

    const place = worker.sessionId !== null ? await ctx.ports.delivery.place(worker.sessionId, worker.harness) : null;
    const receipt: DeliveryReceipt =
        worker.sessionId === null || place?.live === false
            ? { outcome: "nobody-alive", to: worker, at: env.now, ...(place ? { target: place.label } : {}) }
            : await ctx.ports.delivery.deliver({
                  sessionId: worker.sessionId,
                  harness: worker.harness,
                  text: mentionMessage({
                      ref: item.id,
                      title: item.title,
                      who: actorLabel(env.actor),
                      text: input.text,
                  }),
                  key,
              });
    const logged = await write(ctx, { verb: "delivered", ref: item.id, key, receipt });
    return okReply(
        "comment",
        { ...written.data, told: { worker, receipt, key } },
        { diagnostics: [...written.diagnostics, ...logged.diagnostics] }
    );
}
