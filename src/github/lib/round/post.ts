/**
 * Answers and closes a round's threads, and posts its summary. No thread gets the same answer twice, whoever sent the
 * first one: GitHub is read before every post and before every resolve.
 */
import { createHash } from "node:crypto";
import { postRepliesAsOneReview } from "@app/github/lib/review-comments";
import { resolveThreads } from "@app/github/lib/review-threads";
import { logger } from "@genesiscz/utils/logger";
import { defaultRoundIO, type RoundIO } from "./io";
import type { LedgerEntry } from "./ledger";
import {
    DEFERRAL_MARK,
    DEFERRALS,
    hasThread,
    REFUSALS,
    type ReplyItem,
    type ReplyMode,
    type RoundReplies,
    replyBody,
    replyMode,
} from "./reply-file";
import { reviewerOf, withoutBilledMentions } from "./reviewers";
import { endsWithOurReply, type PullThreads, type RoundThread, readPullThreads, splitRepo } from "./threads";

/** Replies per review. */
const BATCH = 10;
/** How long a reply stays visible on an open thread before the final phase closes it. */
const RESOLVE_AFTER_MS = 60_000;

export interface PostRoundArgs {
    repo: string;
    replies: RoundReplies;
    phase: "round" | "final";
    resolve: boolean;
    /** Refs or thread ids. */
    only?: string[];
    dryRun?: boolean;
    resolveAfterMs?: number;
}

export interface PostRoundResult {
    /** Thread ids that got a reply in this run (with dryRun: would get one). */
    posted: string[];
    alreadyAnswered: string[];
    resolved: string[];
    leftOpen: Array<{ threadId: string; where: string; why: string }>;
    failed: Array<{ threadId: string; error: string }>;
}

interface Target {
    item: ReplyItem;
    id: string;
    mode: ReplyMode;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

function sameText(body: string): string {
    return withoutBilledMentions(body)
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

/** Whether the text names every one of the commits, each at whatever length it was written. */
function namesAll(body: string, commits: string[]): boolean {
    const named: string[] = body.toLowerCase().match(/\b[0-9a-f]{7,40}\b/g) ?? [];
    return commits.every((sha) => named.some((other) => other.startsWith(sha) || sha.startsWith(other)));
}

/** Whether somebody, this engine or not, already told the thread what the item would say. */
function isAnswered(thread: RoundThread, viewer: string, item: ReplyItem, told: LedgerEntry | undefined): boolean {
    const ours = thread.replies.filter((comment) => comment.author === viewer);
    const body = sameText(replyBody(item));
    const commits = item.commits ?? [];
    const deferral = DEFERRALS.includes(item.verdict);
    // a deferral says "later" also when the fix came with the same words
    const candidates = ours.filter((comment) => deferral || !comment.body.includes(DEFERRAL_MARK));

    if (candidates.some((comment) => sameText(comment.body) === body)) {
        return true;
    }

    if (commits.length > 0) {
        // an earlier answer with another verdict may name the same commit: only the text above says the new one
        if (told !== undefined && told.verdict !== item.verdict) {
            return false;
        }

        return candidates.some((comment) => namesAll(comment.body, commits));
    }

    if (!endsWithOurReply(thread, viewer)) {
        return false;
    }

    const last = thread.replies.at(-1)?.body ?? "";
    const deferralDone = last.includes(DEFERRAL_MARK) && !deferral;
    return !deferralDone && (told === undefined || told.verdict === item.verdict);
}

/** Why a script must not close the thread, if so. */
function reasonToKeep(thread: RoundThread, viewer: string, target: Target): string | undefined {
    if (reviewerOf(thread.opener, thread.openerType).kind === "person") {
        return `${thread.opener}, a person, opened it`;
    }

    if (REFUSALS.includes(target.item.verdict)) {
        return `the finding is ${target.item.verdict}: only the maintainer closes it`;
    }

    const last = thread.replies.at(-1);

    if (last?.author === viewer) {
        return last.body.includes(DEFERRAL_MARK) ? "our last reply defers it" : undefined;
    }

    // a finding answered in the summary only is closed while nobody has written under it
    if (target.mode === "silent" && thread.total === 1) {
        return undefined;
    }

    if (!last) {
        return "it has no reply of ours";
    }

    const quote = last.body
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200);
    return `${last.author} wrote last: "${quote}"`;
}

export async function postRound(args: PostRoundArgs, io?: RoundIO): Promise<PostRoundResult> {
    const { repo, replies, phase, dryRun = false, only } = args;
    const { pr } = replies;
    const { owner, name } = splitRepo(repo);
    const { client, ledger, now, sleep } = io ?? defaultRoundIO({ repo, pr });
    const result: PostRoundResult = { posted: [], alreadyAnswered: [], resolved: [], leftOpen: [], failed: [] };
    const threaded = replies.items.filter(hasThread);
    const unknown = only?.filter((wanted) => !threaded.some((i) => i.ref === wanted || i.threadId === wanted)) ?? [];

    if (unknown.length > 0) {
        throw new Error(`no item with a thread is named ${unknown.join(", ")}`);
    }

    // checked here, not by the parser: a session ref gets its thread id only after the file is read
    const ids = threaded.flatMap((item) => item.threadId ?? []);
    const twice = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];

    if (twice.length > 0) {
        const names = threaded.filter((item) => twice.includes(item.threadId ?? "")).map((i) => i.ref ?? i.where);
        throw new Error(`items ${names.join(", ")} name the same thread: ${twice.join(", ")}`);
    }

    const selected = threaded.filter(
        (item) => !only || only.some((wanted) => item.ref === wanted || item.threadId === wanted)
    );
    const told = ledger.read();
    const remember = async (items: Array<{ id: string; item: ReplyItem }>, patch: Partial<LedgerEntry>) => {
        const known = ledger.read();
        await ledger.write(
            Object.fromEntries(
                items.map(({ id, item }) => [
                    id,
                    { ...known[id], verdict: item.verdict, replyHash: hash(item.reply), ...patch },
                ])
            )
        );
    };
    const open: Array<{ id: string; item: ReplyItem }> = [];

    for (const item of selected) {
        const id = item.threadId;

        if (!id) {
            result.failed.push({
                threadId: item.ref ?? item.where,
                error: `${item.ref} is a review-session ref; give the item its threadId`,
            });
            continue;
        }

        open.push({ id, item });
    }

    if (open.length === 0) {
        return result;
    }

    let snapshot: PullThreads = await readPullThreads(client, { repo, pr });
    const targets: Target[] = [];
    const queue: Target[] = [];

    for (const { id, item } of open) {
        const thread = snapshot.threads.get(id);

        if (!thread) {
            result.failed.push({ threadId: id, error: `${repo}#${pr} has no such thread` });
            continue;
        }

        const entry = told[id];

        // finished in an earlier run with exactly this answer: done unless somebody reopened it
        if (entry?.resolvedAt && entry.verdict === item.verdict && entry.replyHash === hash(item.reply)) {
            if (thread.isResolved) {
                result.alreadyAnswered.push(id);
            } else {
                const kept = reasonToKeep(thread, snapshot.viewer, { item, id, mode: "now" });
                result.leftOpen.push({
                    threadId: id,
                    where: item.where,
                    why: `reopened after it was resolved${kept ? `; ${kept}` : ""}`,
                });
            }

            continue;
        }

        const changed = entry !== undefined && entry.verdict !== item.verdict;
        const byRule = replyMode(item, { login: thread.opener, accountType: thread.openerType });
        // a thread told another verdict has an outdated last word, so it is answered even where it was silent
        const target: Target = { id, item, mode: byRule === "silent" && changed ? "now" : byRule };
        targets.push(target);

        if (target.mode === "silent") {
            continue;
        }

        if (isAnswered(thread, snapshot.viewer, item, told[id])) {
            result.alreadyAnswered.push(id);
        } else if (target.mode === "now" || phase === "final") {
            queue.push(target);
        } else {
            result.leftOpen.push({ threadId: id, where: item.where, why: "held until the final phase" });
        }
    }

    let postedAt: number | undefined;
    const draftsOf = (id: string) => snapshot.threads.get(id)?.drafts ?? [];
    // what an earlier failed submit left drafted goes first, so one review takes all of it
    queue.sort((a, b) => Number(draftsOf(b.id).length > 0) - Number(draftsOf(a.id).length > 0));
    const threadOfDraft = new Map(queue.flatMap(({ id }) => draftsOf(id).map((draft) => [draft, id] as const)));

    for (let i = 0; i < queue.length; i += BATCH) {
        const batch = queue.slice(i, i + BATCH);
        const failRest = (error: string) => {
            result.failed.push(...queue.slice(i).map(({ id }) => ({ threadId: id, error })));
        };

        if (dryRun) {
            result.posted.push(...batch.map(({ id }) => id));
            continue;
        }

        let sent: Awaited<ReturnType<typeof postRepliesAsOneReview>>;

        try {
            sent = await postRepliesAsOneReview(
                {
                    owner,
                    repo: name,
                    number: pr,
                    replies: batch.map(({ id, item }) => ({ threadId: id, body: replyBody(item) })),
                    threadsVerified: true,
                    resume: { threadOfDraft },
                },
                client
            );
        } catch (error) {
            logger.warn({ error, repo, pr }, "github round: a review of replies failed");
            failRest(error instanceof Error ? error.message : String(error));
            break;
        }

        if (sent.submitFailed) {
            failRest(`review ${sent.submitFailed.reviewId} is not submitted: ${sent.submitFailed.error}`);
            break;
        }

        postedAt = now();
        const landed = batch.filter((target) => sent.posted.some((reply) => reply.threadId === target.id));
        result.posted.push(...landed.map(({ id }) => id));
        result.failed.push(...sent.failed);
        await remember(landed, { postedAt: new Date(postedAt).toISOString(), resolvedAt: undefined });
    }

    if (!args.resolve) {
        return result;
    }

    const unposted = new Set(result.failed.map((failure) => failure.threadId));
    const closing = targets.filter(
        (target) =>
            !unposted.has(target.id) &&
            (target.mode === "silent" || (phase === "final" && !REFUSALS.includes(target.item.verdict)))
    );

    // refusals and deferrals stay open by rule; say so where the phase would otherwise have closed them
    if (phase === "final") {
        for (const target of targets) {
            if (!unposted.has(target.id) && REFUSALS.includes(target.item.verdict)) {
                result.leftOpen.push({
                    threadId: target.id,
                    where: target.item.where,
                    why: `the finding is ${target.item.verdict}: only the maintainer closes it`,
                });
            }
        }
    }

    if (closing.length === 0) {
        return result;
    }

    const waiting = closing.filter((target) => target.mode !== "silent");

    if (waiting.length > 0 && !dryRun) {
        const known = ledger.read();
        const times = waiting.flatMap(({ id }) => {
            const recorded = Date.parse(known[id]?.postedAt ?? "") || 0;
            const last = snapshot.threads.get(id)?.replies.at(-1);
            // a run that died before its ledger write left only GitHub's time; without either, count from now
            const published =
                last?.author === snapshot.viewer ? Date.parse(last.publishedAt ?? "") || (recorded ? 0 : now()) : 0;
            return Math.max(recorded, published);
        });
        const newest = Math.max(postedAt ?? 0, ...times);
        const wait = Math.max(0, newest + (args.resolveAfterMs ?? RESOLVE_AFTER_MS) - now());

        if (newest > 0 && wait > 0) {
            await sleep(wait);
            postedAt = newest;
        }
    }

    // whoever answered in the meantime is read before anything closes
    if (postedAt !== undefined) {
        snapshot = await readPullThreads(client, { repo, pr });
    }

    const toResolve: Target[] = [];

    for (const target of closing) {
        const read = snapshot.threads.get(target.id);

        if (!read || read.isResolved) {
            continue;
        }

        // a dry run posts nothing, so the reply it would send stands for the last word
        const planned = { author: snapshot.viewer, accountType: "User", body: replyBody(target.item) };
        const thread =
            dryRun && result.posted.includes(target.id) ? { ...read, replies: [...read.replies, planned] } : read;
        const why = reasonToKeep(thread, snapshot.viewer, target);

        if (why) {
            result.leftOpen.push({ threadId: target.id, where: target.item.where, why });
        } else {
            toResolve.push(target);
        }
    }

    if (dryRun) {
        result.resolved.push(...toResolve.map(({ id }) => id));
        return result;
    }

    if (toResolve.length > 0) {
        const done = await resolveThreads(
            toResolve.map(({ id }) => id),
            client
        );
        result.resolved.push(...done.resolved);
        result.failed.push(...done.failed);
        await remember(
            toResolve.filter(({ id }) => done.resolved.includes(id)),
            { resolvedAt: new Date(now()).toISOString() }
        );
    }

    return result;
}

export interface PostSummaryArgs {
    repo: string;
    pr: number;
    round: number;
    /** Tells apart two summaries of one round, e.g. per slice of a PR. */
    part?: string;
    body: string;
}

export function summaryMarker({ round, part }: { round: number; part?: string }): string {
    return `<!-- genesis-tools: review-round ${round}${part ? ` part ${part.replace(/[^\w.-]/g, "_")}` : ""} -->`;
}

const SUMMARY_COMMENTS_QUERY = `query roundSummaries($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    id
    comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { body url viewerDidAuthor } }
  } }
}`;

const ADD_COMMENT = `mutation addRoundSummary($subjectId: ID!, $body: String!) {
  addComment(input: {subjectId: $subjectId, body: $body}) { commentEdge { node { url } } }
}`;

interface SummaryData {
    repository: {
        pullRequest: {
            id: string;
            comments: {
                pageInfo: { hasNextPage: boolean; endCursor: string | null };
                nodes: Array<{ body: string; url: string; viewerDidAuthor: boolean }>;
            };
        } | null;
    } | null;
}

export async function postSummary(args: PostSummaryArgs, io?: RoundIO): Promise<{ url: string; posted: boolean }> {
    const { repo, pr } = args;
    const { client } = io ?? defaultRoundIO({ repo, pr });
    const marker = summaryMarker(args);
    let after: string | null = null;
    let subjectId = "";

    do {
        const data: SummaryData = await client.graphql<SummaryData>(SUMMARY_COMMENTS_QUERY, {
            ...splitRepo(repo),
            number: pr,
            after,
        });
        const pull = data.repository?.pullRequest;

        if (!pull) {
            throw new Error(`${repo}#${pr} is not a pull request this login can read`);
        }

        subjectId = pull.id;
        const sent = pull.comments.nodes.find((comment) => comment.viewerDidAuthor && comment.body.includes(marker));

        if (sent) {
            return { url: sent.url, posted: false };
        }

        after = pull.comments.pageInfo.hasNextPage ? pull.comments.pageInfo.endCursor : null;
    } while (after);

    const added = await client.graphql<{ addComment: { commentEdge: { node: { url: string } } } }>(ADD_COMMENT, {
        subjectId,
        body: `${withoutBilledMentions(args.body).trimEnd()}\n\n${marker}\n`,
    });

    return { url: added.addComment.commentEdge.node.url, posted: true };
}
