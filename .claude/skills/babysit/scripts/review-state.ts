/**
 * The one reader of a pull request's review state: every thread, review, PR comment and check run of its head, all
 * pages, and the rules its views share: who reviewed this head, who refused and why, who asked for changes, which
 * threads wait for our answer, and what blocks a merge. round-ready, watch-reviews, audit-reviews, merge-train and
 * land are views of it, so they cannot disagree about one PR.
 *
 * No rule names a reviewer. A bot is an account that GitHub types as Bot; every other account is a person. A bot is
 * expected only while it reviews: one that reviewed no PR of the repository for 7 days is "silent since <date>" and
 * nothing waits for it. A bot that refused a head (a rate limit, a size limit) is "not reviewed: <why>", never done.
 */
import { createHash } from "node:crypto";
import { declaredReviewClass } from "@app/github/lib/review-threads";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { HIGH_SEVERITY_LABELS } from "@genesiscz/utils/review-text/declared-class";

export type Gh = (args: string[]) => Promise<string>;

export interface Author {
    login: string;
    bot: boolean;
}

export interface Comment {
    id: string;
    author: Author;
    at: string;
    body: string;
}

export interface Thread {
    id: string;
    path: string;
    line: number | null;
    resolved: boolean;
    resolvedBy?: string;
    /** Every comment, the opening one first. */
    comments: Comment[];
}

export interface Review extends Comment {
    state: string;
    commit: string;
    /** False for the review object GitHub makes around replies to threads: that is an answer, not a review. */
    real: boolean;
}

export interface Check {
    /** The slug of the GitHub App that made the check run: a review bot's is its login. */
    app?: string;
    running: boolean;
    conclusion: string;
    title: string;
    /** For a job that passed although one of its steps failed (`continue-on-error`): its name and where it failed. */
    hiddenFailure?: string;
}

export interface ReviewSnapshot {
    me: string;
    number: number;
    title: string;
    state: string;
    draft: boolean;
    mergedAt?: string;
    base: string;
    branch: string;
    fork: boolean;
    head: string;
    /** The last force-push, or "". */
    forcedAt: string;
    mergeable: string;
    lines: number;
    /** GitHub's rollup of every check of the head, or "". Read it through `ciOf`. */
    rollup: string;
    threads: Thread[];
    reviews: Review[];
    comments: Comment[];
    checks: Check[];
}

export interface Reviewer extends Author {
    /** What it did with the current head. */
    head: "reviewed" | "running" | "refused" | "none";
    text: string;
    /** A bot that reviewed a PR of this repository in the last 7 days. A person is never expected. */
    expected: boolean;
    /** It reviewed this PR, at any head. */
    reviewedPr: boolean;
    /** Its standing request for changes: a bot's only at the head, a person's until that person takes it back. */
    objection?: Review;
}

interface RawComment {
    id: string;
    author: { __typename: string; login: string } | null;
    createdAt: string;
    body: string;
}

interface Connection<T> {
    nodes: T[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

interface RawThread {
    id: string;
    path: string;
    line: number | null;
    isResolved: boolean;
    resolvedBy: { login: string } | null;
    opening: { nodes: RawComment[] };
    latest: { nodes: RawComment[]; pageInfo: { hasPreviousPage: boolean } };
}

interface RawReview extends RawComment {
    state: string;
    commit: { oid: string } | null;
    comments: Connection<RawReviewComment>;
}

interface RawReviewComment {
    replyTo: { id: string } | null;
}

interface RawCheck {
    id?: string;
    name?: string;
    status?: string;
    conclusion?: string | null;
    title?: string | null;
    checkSuite?: { app: { slug: string } | null } | null;
    annotations?: Connection<RawAnnotation> | null;
    state?: string;
}

interface RawAnnotation {
    annotationLevel: string | null;
    message: string;
    path: string;
    location: { start: { line: number } } | null;
}

interface RawPr {
    number: number;
    title: string;
    state: string;
    isDraft: boolean;
    mergedAt: string | null;
    baseRefName: string;
    headRefName: string;
    headRefOid: string;
    isCrossRepository: boolean;
    mergeable: string;
    additions: number;
    deletions: number;
    reviewThreads: Connection<RawThread>;
    reviews: Connection<RawReview>;
    comments: Connection<RawComment>;
    commits: {
        nodes: Array<{ commit: { statusCheckRollup: { state: string; contexts: Connection<RawCheck> } | null } }>;
    };
    timelineItems: { nodes: Array<{ createdAt?: string }> };
}

interface Reply<T> {
    data?: T;
    errors?: Array<{ message: string }>;
}

const EXPECTED_MS = 7 * 24 * 60 * 60 * 1000;
const PAGE = "pageInfo{hasNextPage endCursor}";
const COMMENT = "id author{__typename login} createdAt body";
const REPLY_TO = "replyTo{id}";
const ANNOTATION = "annotationLevel message path location{start{line}}";
const PR_QUERY = `query($owner:String!,$name:String!,$n:Int!,$threads:String,$reviews:String,$comments:String,$checks:String){viewer{login} repository(owner:$owner,name:$name){pullRequest(number:$n){
 number title state isDraft mergedAt baseRefName headRefName headRefOid isCrossRepository mergeable additions deletions
 reviewThreads(first:100,after:$threads){${PAGE} nodes{id path line isResolved resolvedBy{login} opening:comments(first:1){nodes{${COMMENT}}} latest:comments(last:20){pageInfo{hasPreviousPage} nodes{${COMMENT}}}}}
 reviews(first:100,after:$reviews){${PAGE} nodes{id author{__typename login} createdAt:submittedAt body state commit{oid} comments(first:1){${PAGE} nodes{${REPLY_TO}}}}}
 comments(first:100,after:$comments){${PAGE} nodes{${COMMENT}}}
 commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100,after:$checks){${PAGE} nodes{... on CheckRun{id name status conclusion title checkSuite{app{slug}} annotations(first:20){${PAGE} nodes{${ANNOTATION}}}} ... on StatusContext{state}}}}}}}
 timelineItems(last:1,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){nodes{... on HeadRefForcePushedEvent{createdAt}}}}}}`;
const RECENT_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(first:30,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{reviews(last:100){nodes{id author{__typename login} state body submittedAt}}}}}}`;

/** `gh` until a deadline: a call gets at most 30 s of the time that is left, and a child that passes it is killed. */
export function ghUntil(deadline: number, command = ["gh"]): Gh {
    return async (args) => {
        const left = deadline - Date.now();

        if (left <= 0) {
            throw new Error("the GitHub read deadline expired");
        }

        const child = Bun.spawn([...command, ...args], {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            env: env.getProcessEnv(),
            timeout: Math.min(30_000, left),
            killSignal: "SIGKILL",
        });
        const [out, error, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
        ]);

        if (child.signalCode === "SIGKILL") {
            throw new Error("a GitHub read passed its deadline and was stopped");
        }

        if (code !== 0) {
            throw new Error(error.trim().slice(0, 200) || `gh exited ${code}`);
        }

        return out;
    };
}

/** One GraphQL read. A reply with errors, or without data, is an error, never an empty state. */
export async function graphql<T>(gh: Gh, query: string, variables: Record<string, string | number>): Promise<T> {
    const args = Object.entries(variables).flatMap(([key, value]) => [
        typeof value === "number" ? "-F" : "-f",
        `${key}=${value}`,
    ]);
    const reply = SafeJSON.parse(await gh(["api", "graphql", "-f", `query=${query}`, ...args]), {
        strict: true,
    }) as Reply<T>;

    if (!reply.data || reply.errors?.length) {
        throw new Error(reply.errors?.map((error) => error.message).join("; ") || "GitHub answered without data");
    }

    return reply.data;
}

/** The pages of one node's connection that follow `after`, or all of them without it. */
async function readNodePages<T>({
    gh,
    id,
    type,
    field,
    selection,
    after,
}: {
    gh: Gh;
    id: string;
    type: string;
    field: string;
    selection: string;
    after?: string | null;
}): Promise<T[]> {
    const query = `query($id:ID!,$cursor:String){node(id:$id){... on ${type}{page:${field}(first:100,after:$cursor){${PAGE} nodes{${selection}}}}}}`;
    const all: T[] = [];
    let cursor = after ?? undefined;

    for (;;) {
        const variables: Record<string, string> = cursor ? { id, cursor } : { id };
        const { node } = await graphql<{ node: { page: Connection<T> } | null }>(gh, query, variables);

        if (!node) {
            throw new Error(`GitHub has no ${type} ${id}`);
        }

        const { nodes, pageInfo } = node.page;
        all.push(...nodes);

        if (!pageInfo.hasNextPage) {
            return all;
        }

        if (!pageInfo.endCursor || pageInfo.endCursor === cursor) {
            throw new Error(`the ${field} of ${id} have a next page without a cursor`);
        }

        cursor = pageInfo.endCursor;
    }
}

/** False for the review object GitHub makes around replies to threads. */
function isReal(state: string, body: string, comments: readonly RawReviewComment[]): boolean {
    return state !== "COMMENTED" || body.trim() !== "" || comments.some((entry) => entry.replyTo === null);
}

export function repoVariables(repo: string): { owner: string; name: string } {
    const [owner, name] = repo.split("/");
    return { owner, name };
}

function comment(raw: RawComment): Comment {
    // GitHub gives no author for a deleted account.
    const author = { login: raw.author?.login ?? "ghost", bot: raw.author?.__typename === "Bot" };
    return { id: raw.id, author, at: raw.createdAt, body: raw.body };
}

function thread(raw: RawThread): Thread {
    const opening = raw.opening.nodes.map(comment);
    const later = raw.latest.nodes.map(comment).filter((entry) => entry.id !== opening[0]?.id);
    return {
        id: raw.id,
        path: raw.path,
        line: raw.line,
        resolved: raw.isResolved,
        resolvedBy: raw.resolvedBy?.login.replace(/\[bot\]$/, ""),
        comments: [...opening, ...later],
    };
}

function review(raw: RawReview): Review {
    const real = isReal(raw.state, raw.body, raw.comments.nodes);
    return { ...comment(raw), state: raw.state, commit: raw.commit?.oid ?? "", real };
}

/**
 * GitHub ends a job with a step that failed under `continue-on-error` as a success. The runner still marks every failed
 * step with an error of its own, and the test runner marks the place, so the job's annotations tell the two apart.
 */
function hiddenFailure(check: RawCheck): string | undefined {
    const errors = (check.annotations?.nodes ?? []).filter((entry) => entry.annotationLevel === "FAILURE");
    const isExit = (entry: RawAnnotation) => /^Process completed with exit code [1-9]/.test(entry.message);

    if (check.conclusion !== "SUCCESS" || !errors.some(isExit)) {
        return undefined;
    }

    const places = errors
        .filter((entry) => !isExit(entry) && /\.[a-z]+$/i.test(entry.path))
        .map((entry) => `${entry.path}:${entry.location?.start.line ?? "?"}`);
    return `${check.name ?? "a job"}${places.length > 0 ? ` (${[...new Set(places)].join(", ")})` : ""}`;
}

/** The whole review state of one PR. An incomplete page or a head that moves during the read is an error. */
export async function readPr({ repo, pr, gh }: { repo: string; pr: string | number; gh: Gh }): Promise<ReviewSnapshot> {
    const cursors: Record<string, string> = {};
    const finished = new Set<string>();
    const threads: RawThread[] = [];
    const reviews: RawReview[] = [];
    const comments: RawComment[] = [];
    const checks: RawCheck[] = [];
    let first: { me: string; raw: RawPr } | undefined;
    const take = <T>(key: string, connection: Connection<T>, output: T[]) => {
        if (finished.has(key)) {
            return;
        }

        output.push(...connection.nodes);

        if (!connection.pageInfo.hasNextPage) {
            finished.add(key);
            return;
        }

        const cursor = connection.pageInfo.endCursor;

        if (!cursor || cursor === cursors[key]) {
            throw new Error(`the ${key} of #${pr} have a next page without a cursor`);
        }

        cursors[key] = cursor;
    };

    do {
        const data = await graphql<{ viewer: { login: string }; repository: { pullRequest: RawPr | null } }>(
            gh,
            PR_QUERY,
            { ...repoVariables(repo), n: Number(pr), ...cursors }
        );
        const raw = data.repository.pullRequest;

        if (!raw) {
            throw new Error(`${repo} has no PR #${pr}`);
        }

        first ??= { me: data.viewer.login, raw };

        if (raw.headRefOid !== first.raw.headRefOid) {
            throw new Error(`the head of #${pr} moved during the read`);
        }

        take("threads", raw.reviewThreads, threads);
        take("reviews", raw.reviews, reviews);
        take("comments", raw.comments, comments);
        take(
            "checks",
            raw.commits.nodes[0]?.commit.statusCheckRollup?.contexts ?? {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
            },
            checks
        );
    } while (finished.size < 4);

    // The connections inside a node are read further only when GitHub says they are cut.
    for (const entry of threads) {
        if (entry.latest.pageInfo.hasPreviousPage) {
            entry.latest.nodes = await readNodePages<RawComment>({
                gh,
                id: entry.id,
                type: "PullRequestReviewThread",
                field: "comments",
                selection: COMMENT,
            });
        }
    }

    for (const entry of reviews) {
        const { id, state, body, comments: inline } = entry;

        if (!isReal(state, body, inline.nodes) && inline.pageInfo.hasNextPage) {
            const rest = await readNodePages<RawReviewComment>({
                gh,
                id,
                type: "PullRequestReview",
                field: "comments",
                selection: REPLY_TO,
                after: inline.pageInfo.endCursor,
            });
            inline.nodes.push(...rest);
        }
    }

    for (const { id, conclusion, annotations } of checks) {
        // Only a green job's annotations are read, by hiddenFailure.
        if (id && conclusion === "SUCCESS" && annotations?.pageInfo.hasNextPage) {
            const rest = await readNodePages<RawAnnotation>({
                gh,
                id,
                type: "CheckRun",
                field: "annotations",
                selection: ANNOTATION,
                after: annotations.pageInfo.endCursor,
            });
            annotations.nodes.push(...rest);
        }
    }

    const { me, raw } = first;
    const submitted = reviews.filter((entry) => entry.state !== "PENDING").map(review);
    const heads = checks.map((check) => ({
        app: check.checkSuite?.app?.slug,
        running: check.status !== undefined && check.status !== "COMPLETED",
        conclusion: check.conclusion ?? check.state ?? "",
        title: check.title ?? "",
        hiddenFailure: hiddenFailure(check),
    }));

    return {
        me,
        number: raw.number,
        title: raw.title,
        state: raw.state,
        draft: raw.isDraft,
        mergedAt: raw.mergedAt ?? undefined,
        base: raw.baseRefName,
        branch: raw.headRefName,
        fork: raw.isCrossRepository,
        head: raw.headRefOid,
        forcedAt: raw.timelineItems.nodes.at(-1)?.createdAt ?? "",
        mergeable: raw.mergeable,
        lines: raw.additions + raw.deletions,
        rollup: raw.commits.nodes[0]?.commit.statusCheckRollup?.state ?? "",
        threads: threads.map(thread),
        reviews: submitted,
        comments: comments.map(comment),
        checks: heads,
    };
}

/** When each bot last reviewed one of the 30 PRs of the repository that changed last. */
export async function readRecentReviewers({
    repo,
    gh,
    now = Date.now(),
}: {
    repo: string;
    gh: Gh;
    now?: number;
}): Promise<Map<string, string>> {
    interface Recent {
        id: string;
        author: RawComment["author"];
        state: string;
        body: string;
        submittedAt: string | null;
    }

    const data = await graphql<{
        repository: { pullRequests: { nodes: Array<{ reviews: { nodes: Recent[] } }> } };
    }>(gh, RECENT_QUERY, repoVariables(repo));
    const recent = new Map<string, string>();
    const saw = (login: string, at: string) => {
        if (at > (recent.get(login) ?? "")) {
            recent.set(login, at);
        }
    };
    const expected = (at: string | undefined) => at !== undefined && now - Date.parse(at) <= EXPECTED_MS;
    let unsure: Array<{ id: string; login: string; at: string }> = [];

    for (const entry of data.repository.pullRequests.nodes.flatMap((node) => node.reviews.nodes)) {
        const { id, author, state, body, submittedAt } = entry;

        if (author?.__typename !== "Bot" || !submittedAt) {
            continue;
        }

        if (isReal(state, body, [])) {
            saw(author.login, submittedAt);
        } else if (expected(submittedAt)) {
            unsure.push({ id, login: author.login, at: submittedAt });
        }
    }

    // A review without body text is real when it opens a thread. Its comments are read apart, and only for a bot
    // that nothing else shows as active: inside the query above they would multiply its cost about thirtyfold.
    unsure = unsure.filter(({ login }) => !expected(recent.get(login))).sort((a, b) => b.at.localeCompare(a.at));

    while (unsure.length > 0) {
        const batch = unsure.slice(0, 100);
        const ids = SafeJSON.stringify(
            batch.map(({ id }) => id),
            { strict: true }
        );
        const { nodes } = await graphql<{
            nodes: Array<{ id: string; comments: Connection<RawReviewComment> } | null>;
        }>(
            gh,
            `query{nodes(ids:${ids}){... on PullRequestReview{id comments(first:20){${PAGE} nodes{${REPLY_TO}}}}}}`,
            {}
        );

        for (const { id, login, at } of batch) {
            const inline = nodes.find((node) => node?.id === id)?.comments;

            if (!inline || expected(recent.get(login))) {
                continue;
            }

            if (!isReal("COMMENTED", "", inline.nodes) && inline.pageInfo.hasNextPage) {
                const rest = await readNodePages<RawReviewComment>({
                    gh,
                    id,
                    type: "PullRequestReview",
                    field: "comments",
                    selection: REPLY_TO,
                    after: inline.pageInfo.endCursor,
                });
                inline.nodes.push(...rest);
            }

            if (isReal("COMMENTED", "", inline.nodes)) {
                saw(login, at);
            }
        }

        unsure = unsure.slice(100).filter(({ login }) => !expected(recent.get(login)));
    }

    return recent;
}

/** Local time (Prague), as every time shown to the owner. */
export function local(iso: string): string {
    return new Date(iso).toLocaleString("sv-SE", { timeZone: "Europe/Prague", dateStyle: "short", timeStyle: "short" });
}

/** Every person who reviewed this PR and every bot that reviews in this repository, with its state at the head. */
export function reviewersOf(pr: ReviewSnapshot, recent: ReadonlyMap<string, string>, now = Date.now()): Reviewer[] {
    const others = pr.reviews.filter((entry) => entry.real && entry.author.login !== pr.me);
    const bots = new Map(recent);

    for (const { author, at } of others) {
        if (author.bot && at > (bots.get(author.login) ?? "")) {
            bots.set(author.login, at);
        }
    }

    return [...new Set([...others.map((entry) => entry.author.login), ...bots.keys()])].map((login) => {
        const mine = others.filter((entry) => entry.author.login === login);
        const lastSeen = bots.get(login);
        const bot = lastSeen !== undefined;
        const expected = bot && now - Date.parse(lastSeen) <= EXPECTED_MS;
        // After a force-push GitHub moves an earlier review onto the new head when the patch matches, so the commit
        // alone is no proof that the reviewer saw this tree.
        const saw = (entry: Review) => entry.commit === pr.head && entry.at > pr.forcedAt;
        const opinion = mine.findLast((entry) => /^(APPROVED|CHANGES_REQUESTED|DISMISSED)$/.test(entry.state));
        const objection =
            opinion?.state === "CHANGES_REQUESTED" && (!bot || saw(opinion)) ? { objection: opinion } : {};
        const base = { login, bot, expected, reviewedPr: mine.length > 0, ...objection };
        const runs = pr.checks.filter((check) => check.app === login);

        // Before the review of the head: a bot can review the same head a second time.
        if (runs.some((check) => check.running)) {
            return { ...base, head: "running", text: "reviews the head now" };
        }

        const atHead = mine.findLast(saw);

        if (atHead) {
            return { ...base, head: "reviewed", text: `${atHead.state} ${local(atHead.at)}` };
        }

        const run = runs.at(-1);

        if (run) {
            const why = run.title.replace(/^review\s+/i, "") || run.conclusion.toLowerCase();
            return run.conclusion === "SUCCESS" && !/skipped|limit|paused/i.test(run.title)
                ? { ...base, head: "reviewed", text: "clean (its check passed, no review text)" }
                : { ...base, head: "refused", text: `not reviewed: ${why}` };
        }

        const last = mine.at(-1);
        const text =
            bot && !expected
                ? `silent since ${local(lastSeen).slice(0, 10)}`
                : last
                  ? `${last.state} at an older head`
                  : "has not reviewed this PR";
        return { ...base, head: "none", text };
    });
}

/** Every reviewer that is expected answered for this head, with a review or a refusal, and none is at work on it. */
export function settled(reviewers: readonly Reviewer[]): boolean {
    return reviewers.every(({ head, expected }) => head !== "running" && (head !== "none" || !expected));
}

const FINDING_START = /^(?:\s|<[^>]*>|[*_>#]|\p{Extended_Pictographic}|\u{FE0F})*/u;
const BLOCKING = [...HIGH_SEVERITY_LABELS, "security"];
const BLOCKING_WORD = new RegExp(
    String.raw`^(${[...BLOCKING, "blocker", "p0", "p1"].join("|")})\s*(?:<|\*|_|:|\||·|\)|\]|$)`,
    "i"
);
const BLOCKING_BADGE = new RegExp(String.raw`!\[(${[...BLOCKING, "p0", "p1"].join("|")})\b[^\]]*\]`, "i");
const CONVENTIONAL = /^[a-z]+\s*\(([^)]*)\)\s*:/i;

/**
 * The label that makes a finding block a merge (critical, high, major, security), or null. The reviewer must declare
 * it: a bot's header line, a priority badge, a conventional comment ("issue (security): …") or a label that stands
 * alone at the start. Words in the prose never count.
 */
export function blockingLabel(body: string): string | null {
    const declared = declaredReviewClass(body);

    if (declared) {
        return declared.category === "security" ? "security" : declared.severity === "high" ? "high" : null;
    }

    const line = body.split("\n").find((entry) => entry.trim() !== "" && !/^\s*<!--.*-->\s*$/.test(entry)) ?? "";
    const text = line.replace(FINDING_START, "");
    const label = BLOCKING_BADGE.exec(line)?.[1] ?? BLOCKING_WORD.exec(text)?.[1];
    const listed = CONVENTIONAL.exec(text)?.[1].split(/[,\s]+/) ?? [];
    return (
        (label ?? listed.find((entry) => [...BLOCKING, "blocking"].includes(entry.toLowerCase())))?.toLowerCase() ??
        null
    );
}

/** Where a review keeps findings that have no thread: CodeRabbit's "Outside diff range" block, an "Outside diff" badge in its newer layout. */
export const OUTSIDE_DIFF = /Outside diff|outside the diff/i;
/** What ends that block: the next part of the review body. */
const BODY_PART_END =
    /Prompt to fix all issues|Nitpick comments|Additional comments|Duplicate comments|Review details|^---$/im;

/** How many findings outside the diff a review body declares Critical, High, Major or Security. */
export function bodyBlockers(body: string): number {
    const start = body.search(OUTSIDE_DIFF);

    if (start === -1) {
        return 0;
    }

    const rest = body.slice(start);
    const end = rest.slice(1).search(BODY_PART_END);
    const block = end === -1 ? rest : rest.slice(0, end + 1);
    // One finding per list item (newer layout) or per "`12-20`:" line range (older layout); its header is any line.
    return block
        .split(/<li>|^`\d+(?:-\d+)?`:/m)
        .filter((finding) => finding.split("\n").some((line) => blockingLabel(line) !== null)).length;
}

/** The newest word on a thread is not ours: it is unanswered, or somebody answered our answer. */
export function waitsForUs(pr: ReviewSnapshot, entry: Thread): boolean {
    return entry.comments.at(-1)?.author.login !== pr.me;
}

export function openThreads(pr: ReviewSnapshot): Thread[] {
    return pr.threads.filter((entry) => !entry.resolved);
}

/** A person's PR comments that no later comment of ours answers by name. */
export function unansweredComments(pr: ReviewSnapshot): Comment[] {
    return pr.comments.filter(
        ({ author, at }) =>
            !author.bot &&
            author.login !== pr.me &&
            !pr.comments.some(
                (answer) => answer.author.login === pr.me && answer.at > at && answer.body.includes(`@${author.login}`)
            )
    );
}

/**
 * What stops a merge, one line each, CI apart (`ciOf`): a standing request for changes, an open thread that
 * declares critical, high, major or security, a person's thread or comment that waits for our answer, and a declared
 * finding outside the diff. `acknowledged` holds the ids of reviews and comments that were read and settled; an open
 * thread has no such way out, because resolving it is the way out.
 */
export function mergeBlockers(
    pr: ReviewSnapshot,
    reviewers: readonly Reviewer[],
    acknowledged: ReadonlySet<string> = new Set()
): string[] {
    const threads = openThreads(pr).flatMap((entry) => {
        const [opening] = entry.comments;
        const label = blockingLabel(opening?.body ?? "");
        const where = `${opening?.author.login} ${entry.path}:${entry.line ?? "?"}`;

        if (label) {
            return [`open ${label} thread: ${where}`];
        }

        const person = opening && !opening.author.bot && opening.author.login !== pr.me;
        return person && waitsForUs(pr, entry) ? [`a person waits for our answer: ${where}`] : [];
    });
    const bodies = pr.reviews
        .filter(({ id, author, body }) => author.login !== pr.me && !acknowledged.has(id) && bodyBlockers(body) > 0)
        .map(({ id, author }) => `finding outside the diff: ${author.login} in review ${id}`);
    const comments = unansweredComments(pr)
        .filter(({ id }) => !acknowledged.has(id))
        .map(({ id, author }) => `a person's PR comment has no answer: ${author.login} ${id}`);
    return [
        ...reviewers.flatMap(({ login, objection }) => (objection ? [`changes requested by ${login}`] : [])),
        ...threads,
        ...bodies,
        ...comments,
    ];
}

export type Ci = "SUCCESS" | "FAILURE" | "PENDING" | "NONE" | "HIDDEN_FAILURE";

/** The green jobs of the head that hold a failed step, as text for a person. */
export function hiddenFailures(pr: ReviewSnapshot): string[] {
    return pr.checks.flatMap((check) => check.hiddenFailure ?? []);
}

/**
 * NONE: only review bots ran on the head, so it has no CI result, whatever they said. HIDDEN_FAILURE: every job is
 * green, and a step of one of them failed.
 */
export function ciOf(pr: ReviewSnapshot, reviewers: readonly Reviewer[]): Ci {
    if (/^(FAILURE|ERROR)$/.test(pr.rollup)) {
        return "FAILURE";
    }

    if (/^(PENDING|EXPECTED)$/.test(pr.rollup)) {
        return "PENDING";
    }

    if (hiddenFailures(pr).length > 0) {
        return "HIDDEN_FAILURE";
    }

    const bots = new Set(reviewers.map(({ login }) => login));
    return pr.checks.some(({ app }) => !app || !bots.has(app)) ? "SUCCESS" : "NONE";
}

/** Changes when somebody says or settles something. An edit of a comment does not count: bots edit theirs all day. */
export function activityKey(pr: ReviewSnapshot): string {
    const others = (entries: readonly Comment[]) =>
        entries.filter((entry) => entry.author.login !== pr.me).map((entry) => entry.id);
    const threads = pr.threads.map((entry) => [entry.id, entry.resolved, entry.comments.at(-1)?.id]);
    return createHash("sha256")
        .update(SafeJSON.stringify([threads, others(pr.reviews), others(pr.comments), pr.forcedAt]))
        .digest("hex")
        .slice(0, 8);
}
