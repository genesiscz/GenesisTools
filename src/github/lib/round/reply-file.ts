/**
 * The review round's reply file: JSON, validated strictly, read by the summary and by the posting step, so a
 * malformed file stops both with the same report: every problem with its JSON path and nothing posted.
 */
import { SafeJSON } from "@genesiscz/utils/json";
import { isObject } from "@genesiscz/utils/object";
import { HIGH_SEVERITY_LABELS } from "@genesiscz/utils/review-text/declared-class";
import { reviewerOf, withoutBilledMentions } from "./reviewers";

export const VERDICTS = [
    "fixed",
    "partly-fixed",
    "rejected",
    "already-done",
    "belongs-elsewhere",
    "no-change",
    "deferred",
] as const;
export type Verdict = (typeof VERDICTS)[number];

/** The reviewer's severity label, lower-cased. A security finding is "security" whatever level it was given. */
export const SEVERITIES = ["critical", "major", "high", "security", "medium", "minor", "low"] as const;
export type ReplySeverity = (typeof SEVERITIES)[number];

/** Severities whose thread always gets a reply on the thread, from any reviewer. */
export const REPLY_SEVERITIES: readonly ReplySeverity[] = SEVERITIES.filter(
    (label) => label === "security" || HIGH_SEVERITY_LABELS.includes(label)
);

/** Verdicts that leave the work undone: the thread stays open for the maintainer. */
export const DEFERRALS: readonly Verdict[] = ["belongs-elsewhere", "deferred"];

/** Verdicts that decline the suggestion, for now or for good. Their threads are never resolved by the engine. */
export const REFUSALS: readonly Verdict[] = ["rejected", "no-change", ...DEFERRALS];

/** Hidden in a posted deferral, so a later read knows one without the reply file. */
export const DEFERRAL_MARK = "<!-- review-loop: deferred -->";

/** codeBefore and codeAfter are highlights of the change, not the whole function. */
export const MAX_EXCERPT_LINES = 8;

export interface CodeExcerpt {
    lang: string;
    code: string;
}

export interface ReplyItem {
    /** GitHub's review-thread id (PRRT_…). */
    threadId?: string;
    /** A label for the reader. Only `t<N>` without a threadId addresses a thread, in a review session. */
    ref?: string;
    reviewer: string;
    where: string;
    title: string;
    context: string;
    severity: ReplySeverity;
    verdict: Verdict;
    /** Why a "deferred" finding is not fixed in this round. */
    reason?: string;
    commits?: string[];
    codeBefore?: CodeExcerpt;
    codeAfter?: CodeExcerpt;
    howFixed?: string;
    verdictNote?: string;
    /** 0-100. */
    confidence: number;
    /** The reviewer asked for an answer on the thread. */
    askedForReply?: boolean;
    /** The model that judged this item, when not the round's `model`. */
    model?: string;
    reply: string;
}

export interface RoundReplies {
    pr: number;
    round: number;
    model: string;
    judge?: string;
    intro: string;
    alsoInPush?: string[];
    items: ReplyItem[];
}

export const REPLY_FILE_SHAPE = `Expected reply-file shape (JSON):
{
  "pr": 457,
  "round": 1,
  "model": "Claude Opus 5.5",   (the model that triaged and fixed this round)
  "judge": "Claude Opus 5.5",   (optional: the model that judged a worker's fixes)
  "intro": "Round 1. The reviewer left 5 findings. All 5 were valid and are fixed.",
  "alsoInPush": ["cacf2ecef: the catalogue ..."],   (optional)
  "items": [
    {
      "threadId": "PRRT_…",     (from \`tools github review expand\`; omit for a finding with no thread)
      "ref": "t5",              (optional: any label)
      "reviewer": "coderabbit",
      "where": "install.sh:63",
      "title": "short title",
      "severity": "${SEVERITIES.join(" | ")}",   (critical, major, high and security get a thread reply)
      "verdict": "${VERDICTS.join(" | ")}",
      "reason": "it waits for the parser of round 4", (required for deferred, whose thread stays open)
      "commits": ["106a101f5"], (non-empty for fixed and partly-fixed)
      "reply": "the reply text posted on the thread",
      "context": "what the reviewer flagged and why",
      "howFixed": "how the fix works",            (required for fixed and partly-fixed)
      "codeBefore": {"lang": "ts", "code": "..."}, (optional, like codeAfter; at most ${MAX_EXCERPT_LINES} lines each)
      "codeAfter": {"lang": "ts", "code": "..."},
      "confidence": 90,                          (0-100)
      "verdictNote": "the suggested change",     (optional)
      "model": "Claude Fable 5.1",               (optional: a different model judged this item)
      "askedForReply": true                      (optional)
    }
  ]
}`;

const TOP_KEYS = ["pr", "round", "model", "judge", "intro", "alsoInPush", "items"];
const ITEM_KEYS = [
    "ref",
    "threadId",
    "reviewer",
    "where",
    "title",
    "verdict",
    "verdictNote",
    "reason",
    "commits",
    "reply",
    "context",
    "howFixed",
    "codeBefore",
    "codeAfter",
    "confidence",
    "model",
    "askedForReply",
    "severity",
];
const SESSION_REF = /^t\d+$/;

/** Whether GitHub has a thread for the item. A finding without one is answered in the round's summary only. */
export function hasThread(item: Pick<ReplyItem, "threadId" | "ref">): boolean {
    return Boolean(item.threadId) || SESSION_REF.test(item.ref ?? "");
}

export type ReplyMode = "now" | "silent" | "held";

/**
 * How an item's thread is answered (the reviewer's row in reviewers.ts decides):
 * "now" is posted in the round and left open; "silent" gets no reply, the round summary carries the answer;
 * "held" is posted when no more rounds are planned. `opener` is the thread's opener when known.
 */
export function replyMode(
    item: Pick<ReplyItem, "reviewer" | "verdict" | "askedForReply" | "severity">,
    opener?: { login: string; accountType: string }
): ReplyMode {
    const { replies } = opener ? reviewerOf(opener.login, opener.accountType) : reviewerOf(item.reviewer);

    if (replies !== "by-severity") {
        return replies === "held" ? "held" : "now";
    }

    return item.askedForReply || REFUSALS.includes(item.verdict) || REPLY_SEVERITIES.includes(item.severity)
        ? "now"
        : "silent";
}

/** The text posted on the thread. */
export function replyBody(item: Pick<ReplyItem, "reply" | "verdict">): string {
    const reply = withoutBilledMentions(item.reply);
    return DEFERRALS.includes(item.verdict) ? `${reply}\n\n${DEFERRAL_MARK}` : reply;
}

function isVerdict(value: unknown): value is Verdict {
    return VERDICTS.some((verdict) => verdict === value);
}

function isSeverity(value: unknown): value is ReplySeverity {
    return SEVERITIES.some((severity) => severity === value);
}

function text(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function show(value: unknown): string {
    return SafeJSON.stringify(value, { strict: true })?.slice(0, 60) ?? "undefined";
}

function excerptOf(value: unknown, at: string, problems: string[]): CodeExcerpt | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (!isObject(value) || typeof value.lang !== "string" || typeof value.code !== "string") {
        problems.push(`${at}: expected {"lang": "...", "code": "..."}, got ${show(value)}`);
        return undefined;
    }

    const count = value.code.trim().split("\n").length;

    if (count > MAX_EXCERPT_LINES) {
        problems.push(
            `${at}: ${count} lines; an excerpt is a highlight, at most ${MAX_EXCERPT_LINES} lines: keep only the lines that changed`
        );
    }

    return { lang: value.lang, code: value.code };
}

function itemOf(raw: unknown, at: string, problems: string[]): ReplyItem | undefined {
    if (!isObject(raw)) {
        problems.push(`${at}: expected an object`);
        return undefined;
    }

    const before = problems.length;

    for (const key of Object.keys(raw)) {
        if (!ITEM_KEYS.includes(key)) {
            problems.push(`${at}.${key}: unknown field (allowed: ${ITEM_KEYS.join(", ")})`);
        }
    }

    const { threadId, ref, askedForReply, severity, verdict, confidence } = raw;

    if (threadId !== undefined && (typeof threadId !== "string" || !/^PRRT_[\w-]+$/.test(threadId))) {
        problems.push(`${at}.threadId: expected a review-thread id "PRRT_…", got ${show(threadId)}`);
    }

    if (askedForReply !== undefined && typeof askedForReply !== "boolean") {
        problems.push(`${at}.askedForReply: expected true or false, got ${show(askedForReply)}`);
    }

    if (ref !== undefined && (typeof ref !== "string" || ref.trim() === "")) {
        problems.push(`${at}.ref: expected a label such as "t5", or no ref at all, got ${show(ref)}`);
    }

    const required = (field: "reviewer" | "where" | "title" | "reply" | "context"): string => {
        const value = raw[field];

        if (typeof value !== "string" || value.trim() === "") {
            problems.push(`${at}.${field}: expected a non-empty string, got ${show(value)}`);
            return "";
        }

        return value;
    };
    const reviewer = required("reviewer");
    const where = required("where");
    const title = required("title");
    const reply = required("reply");
    const context = required("context");

    if (!isSeverity(severity)) {
        problems.push(
            `${at}.severity: ${severity === undefined ? "missing" : `got ${show(severity)}`}; expected one of ${SEVERITIES.join(", ")}`
        );
    }

    if (!isVerdict(verdict)) {
        problems.push(`${at}.verdict: expected one of ${VERDICTS.join(", ")}, got ${show(verdict)}`);
    }

    if (typeof confidence !== "number" || !Number.isInteger(confidence) || confidence < 0 || confidence > 100) {
        problems.push(`${at}.confidence: expected an integer 0-100, got ${show(confidence)}`);
    }

    for (const field of ["reason", "howFixed", "verdictNote", "model"] as const) {
        if (raw[field] !== undefined && typeof raw[field] !== "string") {
            problems.push(`${at}.${field}: expected a string, got ${show(raw[field])}`);
        }
    }

    const needsFix = verdict === "fixed" || verdict === "partly-fixed";

    if (needsFix && !text(raw.howFixed)?.trim()) {
        problems.push(`${at}.howFixed: a "${verdict}" verdict needs "how was this fixed"`);
    }

    if (verdict === "deferred" && !text(raw.reason)?.trim()) {
        problems.push(`${at}.reason: a "deferred" verdict needs the reason, and what it waits for`);
    }

    const codeBefore = excerptOf(raw.codeBefore, `${at}.codeBefore`, problems);
    const codeAfter = excerptOf(raw.codeAfter, `${at}.codeAfter`, problems);
    const listed = raw.commits === undefined ? [] : raw.commits;
    const commits = Array.isArray(listed)
        ? listed.filter((sha): sha is string => typeof sha === "string" && /^[0-9a-f]{7,40}$/.test(sha))
        : [];

    if (!Array.isArray(listed) || commits.length !== listed.length) {
        problems.push(`${at}.commits: expected an array of commit SHAs, got ${show(raw.commits)}`);
    } else if (needsFix && commits.length === 0) {
        problems.push(`${at}.commits: a "${verdict}" verdict needs the fixing commit SHA(s)`);
    }

    if (problems.length > before || !isSeverity(severity) || !isVerdict(verdict) || typeof confidence !== "number") {
        return undefined;
    }

    return {
        threadId: text(threadId),
        ref: text(ref),
        reviewer,
        where,
        title,
        context,
        severity,
        verdict,
        reason: text(raw.reason),
        commits,
        codeBefore,
        codeAfter,
        howFixed: text(raw.howFixed),
        verdictNote: text(raw.verdictNote),
        confidence,
        askedForReply: askedForReply === true ? true : undefined,
        model: text(raw.model),
        reply,
    };
}

function duplicatesOf(values: Array<string | undefined>): string[] {
    const present = values.filter((value): value is string => value !== undefined);
    return [...new Set(present.filter((value, i) => present.indexOf(value) !== i))];
}

export type ParsedRoundReplies = { ok: true; replies: RoundReplies } | { ok: false; problems: string[] };

export function parseRoundReplies(source: string): ParsedRoundReplies {
    let data: unknown;

    try {
        data = SafeJSON.parse(source, { strict: true });
    } catch (error) {
        return {
            ok: false,
            problems: [`$: not valid JSON: ${error instanceof Error ? error.message : String(error)}`],
        };
    }

    if (!isObject(data)) {
        return { ok: false, problems: ["$: the top level is not an object"] };
    }

    const problems: string[] = [];
    const { pr, round, model, intro, judge, alsoInPush } = data;

    if (typeof pr !== "number" || !Number.isInteger(pr)) {
        problems.push(`pr: expected an integer PR number, got ${show(pr)}`);
    }

    if (typeof round !== "number" || !Number.isInteger(round)) {
        problems.push(`round: expected an integer round number, got ${show(round)}`);
    }

    if (typeof model !== "string" || model.trim() === "") {
        problems.push(`model: expected the name of the model that fixed this round, got ${show(model)}`);
    }

    if (typeof intro !== "string" || intro.trim() === "") {
        problems.push(`intro: expected the summary's opening paragraph, got ${show(intro)}`);
    }

    if (judge !== undefined && (typeof judge !== "string" || judge.trim() === "")) {
        problems.push(`judge: expected the name of the model that judged this round, got ${show(judge)}`);
    }

    if (alsoInPush !== undefined && (!Array.isArray(alsoInPush) || alsoInPush.some((x) => typeof x !== "string"))) {
        problems.push(`alsoInPush: expected an array of strings, got ${show(alsoInPush)}`);
    }

    for (const key of Object.keys(data)) {
        if (!TOP_KEYS.includes(key)) {
            problems.push(`${key}: unknown top-level field`);
        }
    }

    const rawItems: unknown[] = Array.isArray(data.items) ? data.items : [];

    if (!Array.isArray(data.items)) {
        problems.push(`items: expected an array, got ${show(data.items)}`);
    }

    const items = rawItems.flatMap((raw, i) => itemOf(raw, `items[${i}]`, problems) ?? []);
    const field = (name: "ref" | "threadId") => rawItems.map((raw) => (isObject(raw) ? text(raw[name]) : undefined));
    const refs = duplicatesOf(field("ref"));
    const ids = duplicatesOf(field("threadId"));

    if (refs.length > 0) {
        problems.push(`items: duplicate refs ${refs.join(", ")}`);
    }

    if (ids.length > 0) {
        problems.push(`items: duplicate threadIds ${ids.join(", ")}`);
    }

    if (
        problems.length > 0 ||
        typeof pr !== "number" ||
        typeof round !== "number" ||
        typeof model !== "string" ||
        typeof intro !== "string"
    ) {
        return { ok: false, problems };
    }

    return {
        ok: true,
        replies: {
            pr,
            round,
            model,
            judge: text(judge),
            intro,
            alsoInPush: Array.isArray(alsoInPush) ? alsoInPush.map(String) : undefined,
            items,
        },
    };
}
