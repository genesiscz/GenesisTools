import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import type { XConversation, XMedia, XPost, XQuotedPost, XReadOutcome, XSkip } from "@genesiscz/utils/x";
import { type DriversResult, drivers as driversMethod, type MediaResult, media, type ReadResult, read } from "./api";

function stamp(iso: string | null): string {
    return iso ? formatLocalDateTimeStamp(iso) : "time unknown";
}

function mediaLine(media: XMedia): string {
    const size = media.width && media.height ? ` ${media.width}x${media.height}` : "";
    const length = media.durationSec ? `, ${Math.round(media.durationSec * 10) / 10} s` : "";
    return `[${media.type}${size}${length}] ${media.url}`;
}

function countsLine({ counts }: XQuotedPost): string {
    return Object.entries(counts)
        .flatMap(([name, value]) => (value === null ? [] : [`${value} ${name}`]))
        .join(", ");
}

function body(post: XQuotedPost): string[] {
    return [
        ...(post.text ? post.text.split("\n") : []),
        ...(post.article ? [`Article: ${post.article.title}`, ...post.article.text.split("\n")] : []),
        ...post.media.map(mediaLine),
        ...(post.card ? [`Card: ${post.card.title} ${post.card.url}`] : []),
        ...(post.poll
            ? [`Poll: ${post.poll.choices.map(({ label, votes }) => `${label} (${votes ?? "?"})`).join(" | ")}`]
            : []),
        ...(post.communityNote ? [`Community note: ${post.communityNote}`] : []),
    ];
}

function quoteLines(post: XPost): string[] {
    if (post.quote) {
        const { quote } = post;
        return [
            `> quotes @${quote.author.handle}, ${stamp(quote.createdAt)}, ${quote.url}`,
            ...body(quote).map((line) => `> ${line}`),
        ];
    }

    return post.quoteId ? [`> quotes post ${post.quoteId}, which nobody can read`] : [];
}

function full(post: XPost): string[] {
    return [
        `@${post.author.handle} (${post.author.name}), ${stamp(post.createdAt)}`,
        post.url,
        "",
        ...body(post),
        ...quoteLines(post),
        ...(countsLine(post) ? ["", countsLine(post)] : []),
    ];
}

function short(post: XPost, depth: number): string[] {
    const pad = "  ".repeat(depth);
    const likes = post.counts.likes ? `, ${post.counts.likes} likes` : "";
    return [
        `${pad}- @${post.author.handle}, ${stamp(post.createdAt)}${likes}, id ${post.id}`,
        ...[...body(post), ...quoteLines(post)].map((line) => `${pad}  ${line}`),
    ];
}

/** Replies under what they answer; one whose parent was not read stands at the top level. */
function replyLines({ post, thread, replies }: XConversation): string[] {
    const known = new Set(replies.map((reply) => reply.id));
    const under = Map.groupBy(replies, (reply) => (known.has(reply.replyTo?.id ?? "") ? reply.replyTo?.id : post.id));
    const placed = new Set([post.id, ...thread.map((one) => one.id)]);
    const lines: string[] = [];

    const walk = (id: string, depth: number): void => {
        for (const reply of under.get(id) ?? []) {
            if (!placed.has(reply.id)) {
                placed.add(reply.id);
                lines.push(...short(reply, depth));
                walk(reply.id, depth + 1);
            }
        }
    };

    walk(post.id, 0);
    return lines;
}

function skipLine({ driver, reason, fix }: XSkip, used: string[]): string {
    return `${driver} ${used.includes(driver) ? "stopped early" : "was skipped"}: ${reason}${fix ? ` (${fix})` : ""}`;
}

function section(title: string, lines: string[]): string[] {
    return lines.length > 0 ? ["", `## ${title}`, "", ...lines] : [];
}

export function renderConversation(conversation: XConversation): string {
    const { post, parents, thread, replies, coverage, drivers, skipped, cached } = conversation;
    const reported = coverage.repliesReported === null ? "" : `, X counts ${coverage.repliesReported}`;
    const rest = coverage.replies ? "all that X shows" : "there are more";

    return [
        ...section(coverage.parents ? "Answers to" : "Answers to (the start is missing)", parents.flatMap(full)).slice(
            1
        ),
        ...section("Post", full(post)).slice(parents.length > 0 ? 0 : 1),
        ...section("Thread by the same author", thread.flatMap(full)),
        // Without replies the title still says how many there are, so nobody takes the post for one without answers.
        ...(replies.length > 0 || !coverage.replies
            ? ["", `## Replies (${replies.length} read${reported}; ${rest})`, "", ...replyLines(conversation)]
            : []),
        "",
        ...(coverage.media ? [] : ["Only the text could be read: the post may have media and a quote."]),
        `Read by ${drivers.join(", ")}${cached ? " a moment ago" : ""}.`,
        ...skipped.map((skip) => skipLine(skip, drivers)),
    ].join("\n");
}

function renderOutcome(outcome: XReadOutcome): string {
    if (outcome.ok) {
        return renderConversation(outcome.conversation);
    }

    const fixes = outcome.skipped.flatMap(({ driver, fix }) => (fix ? [`${driver}: ${fix}`] : []));
    return [outcome.error, ...(fixes.length > 0 ? ["To open another way:", ...fixes] : [])].join("\n");
}

export function renderRead({ posts }: ReadResult): string {
    return posts.map(renderOutcome).join("\n\n---\n\n");
}

export function renderMedia({ files, failed }: MediaResult): string {
    return [
        ...files.map((file) => {
            const size = file.width && file.height ? ` ${file.width}x${file.height}` : "";
            const length = file.durationSec ? `, ${file.durationSec} s` : "";
            return `${file.path}\n  ${file.type}${size}${length}, ${(file.bytes / 1024 ** 2).toFixed(1)} MB, ${file.via}`;
        }),
        ...failed.map(({ ref, error }) => `${ref}: ${error}`),
    ].join("\n");
}

export function renderDrivers({ drivers }: DriversResult): string {
    return drivers
        .map(({ driver, label, gives, ready, note, fix, used, limit, restsUntil }) =>
            [
                `${ready ? "ready" : "off  "}  ${driver}: ${label}`,
                `       gives ${gives}, used ${used} of ${limit}${note ? `; ${note}` : ""}${restsUntil ? `, rests until ${stamp(restsUntil)}` : ""}`,
                ...(fix ? [`       to switch it on: ${fix}`] : []),
            ].join("\n")
        )
        .join("\n");
}

export interface TextAnswer {
    text: string;
    /** Something that was asked for is missing. */
    failed: boolean;
    /** Nothing that was asked for came. */
    empty: boolean;
}

/** The result of a method as the text that a person and an MCP client read. */
export function answerOf(method: string, result: unknown): TextAnswer {
    if (method === read.name) {
        const { posts } = read.result.parse(result);
        const good = posts.filter((post) => post.ok).length;
        return { text: renderRead({ posts }), failed: good < posts.length, empty: good === 0 };
    }

    if (method === media.name) {
        const saved = media.result.parse(result);
        return { text: renderMedia(saved), failed: saved.failed.length > 0, empty: saved.files.length === 0 };
    }

    return { text: renderDrivers(driversMethod.result.parse(result)), failed: false, empty: false };
}
