// The link fixer: the main loop's reply text is rewritten line by line as it streams, so a path, a commit or a
// repeated decision reaches the screen and the transcript as a link (AGENTS.md "Clickable paths"). Code fences,
// existing markdown links and bare URLs are left as they are, and nothing is linked unless it resolves: a path
// that exists, a commit the repository has, a decision asked in an earlier message. Every transform and every
// candidate it rejected goes to `mods-log/links.jsonl` with the reason, to tune the heuristics from real replies.
// A genesis.tools link (a note, a folder, a commit in the hub, a decision) is written only when this Mac opens it
// (`genesis.ts`); else a note gets its plain path and a folder, a commit or a decision stays text. A commit links into
// the PR that holds it when `tools hub link` names one (`commit-links.ts`), in GitHub and GitLab checkouts alike, and a
// hub link the reply built by hand gets its `&amp;` undone and its problems logged as `bad-hub-link`. A PR number links
// in the repository the reply means (`pr-repos.ts`): one written at it, the same number linked before, the nearest
// repository the reply names (a URL, a path, or a known repository's name as a plain word), and only then the session
// checkout's. A session that works in two or more checkouts gets no silent guess: the title the reply wrote after the
// number picks the repository whose PR has it, and with no such evidence the number stays text.
import type { HookStream, PromptComposeSection, TurnStepChunk, TurnStepInput, TurnStepResult } from "claude-code";
import { sessionCheckouts } from "./checkouts";
import { COMMIT, checkHubLink, commitLink, type ForgeProject } from "./commit-links";
import { decisionLink, encodePath, finderLink, type GenesisProbe, genesisProbe, mdLink, workItemLink } from "./genesis";
import {
    addSessionRepos,
    checkoutOf,
    mentionsIn,
    namesIn,
    projectNamed,
    projectOfPath,
    QUALIFIED_PR,
    type RepoMention,
    sameOwner,
    titleMatches,
} from "./pr-repos";
import { agentsDir, type Host, isRecord, logMod, logReading, sessionMessages, timedPart } from "./shared";
import { cliLacks } from "./shared-run";

const DOC = new Set(["md", "mdx", "json", "jsonl", "yaml", "yml", "toml", "log", "txt", "csv"]);
const CODE = new Set([
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "swift",
    "py",
    "go",
    "rs",
    "rb",
    "php",
    "java",
    "kt",
    "sh",
    "zsh",
    "html",
    "css",
    "scss",
    "sql",
    "proto",
    "c",
    "h",
    "m",
    "mm",
    "cpp",
    "vue",
    "svelte",
]);
const ANY_EXT = new Set([
    ...DOC,
    ...CODE,
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "svg",
    "pdf",
    "zst",
    "plist",
    "xml",
    "lock",
    "env",
]);

/** A path as written: absolute or under the home, relative with a slash, or a bare name with a known extension. */
const PATH =
    /(?:~\/|\/(?:Users|tmp|private|opt|var|Applications|Library|Volumes)\/)[^\s`'"()<>[\]|,;]+|(?:\.{1,2}\/)?(?:[\w@.+-]+\/)+[\w@.+-]*(?::\d+(?:-\d+)?)?|[\w@+-][\w@.+-]*\.[a-zA-Z][a-zA-Z0-9]{0,6}(?::\d+(?:-\d+)?)?/g;
const DECISION = /❓\s*DECISION\s+(\d+)/g;
/** A pull request named by number: `#507`, not inside a word or a URL anchor. */
const PR = /(?<![\w/#&])#(\d{1,6})\b/g;
/**
 * A work item id: `w_` and eight letters or digits (`newItemId` in src/utils/work/store/decide.ts), not inside a
 * word, a path or a file name (`w_8hrsi77f/a.ts`, `w_8hrsi77f.ts`); a full stop that ends a sentence may follow.
 */
const WORK_ITEM = /(?<![\w/.-])w_[a-z0-9]{8}(?![\w/-]|\.\w)/g;
/** An email address: its parts name no work item, commit or decision, whatever they look like. */
const EMAIL = /[\w.+%-]+@(?:[\w-]+\.)+[a-zA-Z]{2,}/g;
/** What stays as written: a markdown link, a bare URL, an inline code span (tried as a path on its own). */
const PROTECTED =
    /(\[[^\]\n]*\]\([^)\s]*\))|((?:https?|cursor|genesis-tools|genesis-md|file):\/\/[^\s)]+)|(`[^`\n]+`)/g;

export interface LinkContext {
    host: Host;
    home: string;
    cwd: string;
    root: string | undefined;
    /** The forge project's web path (`owner/repo`, `group/sub/app`): the `repo=` of a commit no PR holds. */
    repo: string | undefined;
    /** The forge of the session's checkout, the last choice for a PR number; `gh` links GitHub PRs only. */
    project: ForgeProject | undefined;
    /** GitHub PR numbers the session's earlier messages linked, with their repository (the latest wins). */
    linked: Map<number, ForgeProject>;
    /** The projects the session's earlier messages named whole. */
    named: ForgeProject[];
    /** The projects of the checkouts the session's tool calls wrote to or changed git state in. */
    worked: ForgeProject[];
    /** The sentence of the current line a position falls in, set by `linkLine`. */
    sentenceAt?: (at: number) => number;
    /** The whole current line, set by `linkLine`: a written title can hold a code span or a URL that splits it. */
    lineText?: string;
    /** What this reply named in the lines above the current one, in order. */
    above: RepoMention[];
    /** What the current line names. */
    line: RepoMention[];
    sessionId: string;
    askedBefore: Set<number>;
    probe: GenesisProbe;
    log: Record<string, unknown>[];
}

/** Paths the tools of this session named, by file name, so a bare `register.tsx` finds its one absolute path. */
const known = new Map<string, Set<string>>();
const commits = new Map<string, boolean>();

function remember(path: unknown): void {
    if (typeof path !== "string" || !path.startsWith("/")) {
        return;
    }

    const name = path.split("/").filter(Boolean).pop();

    if (!name) {
        return;
    }

    const set = known.get(name) ?? new Set<string>();
    set.add(path.replace(/\/+$/, ""));
    known.set(name, set);
}

function extOf(path: string): string {
    const name = path.split("/").pop() ?? "";
    const dot = name.lastIndexOf(".");

    return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * The link target for an absolute path, by kind (AGENTS.md "Clickable paths"), or undefined for a folder this Mac
 * cannot reveal from a link (a plain folder path opens nothing useful).
 */
export function targetFor(
    probe: GenesisProbe,
    path: string,
    kind: "file" | "dir",
    line?: number,
    end?: number
): string | undefined {
    if (kind === "dir") {
        return finderLink(probe, path);
    }

    const ext = extOf(path);

    if (DOC.has(ext)) {
        const md = mdLink(probe, path, line ? `${line}${end ? `-${end}` : ""}` : undefined);

        if (md) {
            return md;
        }
    }

    if (line) {
        return `cursor://file${encodePath(path)}:${line}`;
    }

    return encodePath(path);
}

async function kindOf(host: Host, path: string): Promise<"file" | "dir" | undefined> {
    const stat = await host.stat(path).catch(() => undefined);

    return stat?.kind === "file" || stat?.kind === "dir" ? stat.kind : undefined;
}

/** Resolves one candidate to an existing absolute path, or says why not. */
async function resolve(
    ctx: LinkContext,
    token: string
): Promise<{ path: string; kind: "file" | "dir"; line?: number; end?: number } | { reason: string }> {
    const lineMatch = /^(.*?):(\d+)(?:-(\d+))?$/.exec(token);
    const raw = (lineMatch ? lineMatch[1] : token) ?? token;
    const line = lineMatch ? Number(lineMatch[2]) : undefined;
    const end = lineMatch?.[3] ? Number(lineMatch[3]) : undefined;
    const bare = !raw.includes("/");

    if (bare && !ANY_EXT.has(extOf(raw))) {
        return { reason: "no known extension" };
    }

    const tries: string[] = [];

    if (raw.startsWith("~/")) {
        tries.push(`${ctx.home}${raw.slice(1)}`);
    } else if (raw.startsWith("/")) {
        tries.push(raw);
    } else if (bare) {
        const found = [...(known.get(raw) ?? [])];

        if (found.length > 1) {
            return { reason: `ambiguous: ${found.length} paths in this session` };
        }

        tries.push(...found, `${ctx.cwd}/${raw}`);
    } else {
        const rel = raw.replace(/^\.\//, "");
        tries.push(`${ctx.cwd}/${rel}`);

        if (ctx.root && ctx.root !== ctx.cwd) {
            tries.push(`${ctx.root}/${rel}`);
        }
    }

    for (const path of tries) {
        const clean = path.replace(/\/+$/, "");
        const kind = await kindOf(ctx.host, clean);

        if (kind) {
            return { path: clean, kind, line, end };
        }
    }

    return { reason: "not on disk" };
}

type PullRequest = { title: string; url: string };

/** How long an answer is shared: a PR's title and URL rarely change; a number that is no PR yet may become one. */
const PR_FOUND_TTL_MS = 6 * 60 * 60_000;
const PR_MISSING_TTL_MS = 10 * 60_000;
const PR_MISSING_TTL_S = String(PR_MISSING_TTL_MS / 1000);

const pullRequests = new Map<string, { at: number; pr: PullRequest | null }>();
let prIncludeMissing = false;

/** Forgets PR answers and CLI capability (tests); shared files stay. */
export function forgetPullRequests(): void {
    pullRequests.clear();
    prIncludeMissing = false;
}

/**
 * The system prompt's word on PR references while the links mod is on: a reference the model writes with its
 * repository is one the mod never has to guess, and a guess is what put a PR in the wrong repository before.
 */
export const PR_REFERENCE_SECTION: PromptComposeSection = {
    id: "genesis-tools-mods:pr-references",
    scope: "session",
    text: [
        "# PR and MR references",
        "The genesis-tools-mods links mod turns a bare #123 in your reply into a link, and for that it must guess the repository. Do not make it guess.",
        "Write every PR as a full markdown link with its title: [#123 (title)](https://github.com/owner/repo/pull/123). When you cannot write the link, write owner/repo#123 only in a single-host session. Across GitHub.com and Enterprise hosts, require a verified full URL or leave the reference unlinked. A bare #123 is acceptable only when the session works in one repository and no other repository appears in the reply. In a reply that names PRs of two repositories, write each number as owner/repo#123 or as a full link, even in a list; never rely on a repository name earlier in the sentence.",
    ].join("\n"),
};

/**
 * The PR numbers the mod linked since the last note to the model, keyed `<repo>#<n>`. `certain`: the reply wrote the
 * repository at the number or linked the number itself; every other repository is a guess, and so is the owner given
 * to a name no known project has (`shop#15`).
 */
type LinkedPullRequest = { token: string; repo: string; number: string; why: string; url: string; certain: boolean };
const linkedPullRequests = new Map<string, LinkedPullRequest>();

/**
 * What the model reads about the links: each guessed repository with a warning and the text that makes it certain, and
 * the certain ones as a count. On 2026-11-14 the note listed eleven links alike, and the one wrong guess hid among
 * them. Undefined when every link is certain.
 */
function pullRequestNote(pending: readonly LinkedPullRequest[]): string | undefined {
    const guessed = pending.filter((pr) => !pr.certain);
    const certain = pending.length - guessed.length;

    if (guessed.length === 0) {
        return undefined;
    }

    return [
        "The genesis-tools-mods links mod guessed the repository of these PR numbers in your last message:",
        ...guessed.map(
            (pr) =>
                `- ⚠️ ${pr.token} -> ${pr.url} (guessed: ${pr.why}). Next time write ${pr.repo}#${pr.number}, or [#${pr.number} (<its title>)](${pr.url}) after checking the title.`
        ),
        ...(certain === 0
            ? []
            : certain === 1
              ? ["1 more link was written with its repository and needs no check."]
              : [`${certain} more links were written with their repository and need no check.`]),
        "Check each ⚠️ link. If one is in the wrong repository, tell the user in your next reply that the link was added automatically and is wrong, and give the correct link. To choose the repository yourself, write owner/repo#123 or a full markdown link with the title.",
    ].join("\n");
}

/**
 * The pending PR attribution as context for the main loop's next tool result, so the model reads it in the same turn
 * as the message that holds the links; the entries are taken. Undefined when no link is a guess.
 */
export function takeLinkedPullRequestNote(): string | undefined {
    const note = pullRequestNote([...linkedPullRequests.values()]);
    linkedPullRequests.clear();

    return note;
}

/**
 * Append the pending PR attribution, acknowledging only entries still matching the successful snapshot. A failed
 * append leaves the entries for a later turn, and links recorded during the append are never cleared by it. The turn's
 * end uses it for links of a last message, which no tool result follows. Certain links alone append nothing.
 */
export async function appendLinkedPullRequestNote(append: (note: string) => Promise<unknown>): Promise<void> {
    if (linkedPullRequests.size === 0) {
        return;
    }

    const pending = [...linkedPullRequests.entries()];
    const note = pullRequestNote(pending.map(([, pr]) => pr));

    if (note !== undefined) {
        await append(note);
    }

    for (const [key, pr] of pending) {
        if (linkedPullRequests.get(key) === pr) {
            linkedPullRequests.delete(key);
        }
    }
}

function githubHost(ctx: LinkContext): string {
    return ctx.project?.kind === "github" ? ctx.project.host : "github.com";
}

/** Every project the session and this reply named whole, and the session checkout's. */
function knownProjects(ctx: LinkContext): ForgeProject[] {
    const named = [
        ...ctx.named,
        ...ctx.worked,
        ...[...ctx.above, ...ctx.line].flatMap((m) => (m.project ? [m.project] : [])),
    ];

    return ctx.project ? [...named, ctx.project] : named;
}

/** The GitHub projects the session works in: its checkout's and each one its tool calls changed, once each. */
function workedProjects(ctx: LinkContext): ForgeProject[] {
    const seen = new Map<string, ForgeProject>();

    for (const project of ctx.project ? [ctx.project, ...ctx.worked] : ctx.worked) {
        if (project.kind === "github") {
            seen.set(`${project.host}/${project.path}`.toLowerCase(), project);
        }
    }

    return [...seen.values()];
}

/** The project a mention names: whole, by a name without its owner, or by a path inside a checkout. */
async function mentionProject(ctx: LinkContext, mention: RepoMention): Promise<ForgeProject | undefined> {
    if (mention.project) {
        return mention.project;
    }

    if (mention.name) {
        return projectNamed(mention.name, knownProjects(ctx));
    }

    return mention.path ? projectOfPath(ctx.host, mention.path, ctx.home) : undefined;
}

/**
 * The GitHub repository a bare `#n` at `at` of the current line means, and why; undefined when the reply names a
 * GitLab project there, nothing names a GitHub one, or the session works in several and no evidence picks one
 * (`pr-repos.ts`). `after`: the text right after the number, where a reply writes the PR's title.
 */
function* writtenTitles(after: string): Generator<string> {
    if (!after.startsWith(" (")) {
        return;
    }

    // Check the entire line before yielding: a truncated scan cannot rule out a later matching title.
    const maxChars = 1024;
    const maxBoundaries = 32;
    let end = 2;
    let boundaries = 0;
    while (end < after.length && after[end] !== "\n") {
        if (end - 2 >= maxChars || (after[end] === ")" && ++boundaries > maxBoundaries)) {
            return;
        }
        end++;
    }

    for (let i = 3; i < end; i++) {
        if (after[i] === ")") {
            yield after.slice(2, i);
        }
    }
}

/**
 * How far the written title after a number reaches, 0 for none: to the parenthesis that closes its own group, nested
 * ones included, so a later `(docs)` on the line does not pull the words between into the title. A group that never
 * closes reaches to its last closing parenthesis.
 */
function writtenTitleSpan(after: string): number {
    let span = 0;

    for (const written of writtenTitles(after)) {
        span = written.length + 3;
    }

    if (span === 0) {
        return 0;
    }

    let depth = 0;

    for (let i = 1; i < span; i++) {
        if (after[i] === "(") {
            depth++;
        } else if (after[i] === ")" && --depth === 0) {
            return i + 1;
        }
    }

    return span;
}

function writtenTitleMatches(after: string, title: string): boolean {
    for (const written of writtenTitles(after)) {
        if (titleMatches(written, title)) {
            return true;
        }
    }
    return false;
}

/** A mention's own text: a URL (with the `)` that closes its markdown link), a path, `owner/repo#12` or a name. */
const LIST_HEAD = /(?:https?|genesis-tools):\/\/[^\s)<>"'`\]]+\)?|[\w./~#@-]+/y;
/** What may stand between the numbers of one list: commas, "and", "to", "or", and the numbers themselves. */
const LIST_PART = /\s+|,|(?:and|or|to)\b|#\d{1,6}\b/y;

/**
 * Whether `span`, from a repository mention to a PR number, is a list that mention heads ("Toolbox #923, #925 to #927
 * and #930"): after the mention's own text, only commas, "and", "to", "or", other numbers and the titles written after
 * them. A mention inside an earlier number's title is cut off by the title's parenthesis, so it heads nothing.
 * `numbered`: the mention carries a number itself (`acme/Toolbox#1`), so the title written after it is skipped too. A
 * colon may open the list right after the mention ("Toolbox: #923, #930").
 */
function headsList(span: string, numbered: boolean): boolean {
    LIST_HEAD.lastIndex = 0;
    let i = LIST_HEAD.exec(span)?.[0].length ?? 0;
    i += numbered ? writtenTitleSpan(span.slice(i)) : 0;
    i += span[i] === ":" ? 1 : 0;

    while (i < span.length) {
        LIST_PART.lastIndex = i;
        const part = LIST_PART.exec(span)?.[0];

        if (!part) {
            return false;
        }

        i += part.length;
        i += part.startsWith("#") ? writtenTitleSpan(span.slice(i)) : 0;
    }

    return true;
}

/** Why a repository is guessed when a name no known project has (`shop#15`) gets the session checkout's owner. */
const OWNER_GUESS = "the owner of the session's checkout";
/**
 * The projects guessed that way. Once gh finds the PR, the guess is known for the rest of the reply, and a later
 * `shop#16` or `#15` that finds it is as much a guess as the first.
 */
const ownerGuesses = new WeakSet<ForgeProject>();

async function prRepo(
    ctx: LinkContext,
    n: number,
    { at, after }: { at: number; after: string }
): Promise<{ project: ForgeProject; why: string; certain?: boolean } | undefined> {
    const earlier = [...ctx.above].reverse();

    for (const mention of [...ctx.line, ...earlier]) {
        const project = mention.number === n && !mention.path ? await mentionProject(ctx, mention) : undefined;

        if (project?.kind === "github") {
            return ownerGuesses.has(project)
                ? { project, why: OWNER_GUESS }
                : { project, why: `the reply links #${n} there`, certain: true };
        }
    }

    const before = ctx.linked.get(n);

    if (before) {
        return { project: before, why: `the session linked #${n} there before` };
    }

    // The nearest mention of the same sentence first, then the nearest of the rest of the line.
    const sentence = ctx.sentenceAt?.(at);
    const sameSentence = (m: RepoMention) => !ctx.sentenceAt || ctx.sentenceAt(m.start) === sentence;
    const distance = (m: RepoMention) => (sameSentence(m) ? 0 : 1_000_000) + Math.abs(m.start - at);
    // Before them, a mention earlier in the sentence that heads a list running to this number: on 2026-11-14 "Reservine
    // #923, #925 to #927, #929 and #930, and ReservineBack #1255" linked #930 in ReservineBack, the nearer name.
    const lineText = ctx.lineText;
    const head =
        lineText === undefined
            ? undefined
            : ctx.line
                  .filter((m) => m.start < at && sameSentence(m))
                  .reverse()
                  .find((m) => headsList(lineText.slice(m.start, at), m.number !== undefined));
    // A repository name inside the title written after the number is part of that title, not a pointer to the
    // repository: in a two-checkout session it counts only after the titles were compared.
    const titleFrom = at + `#${n}`.length;
    const titleTo = titleFrom + writtenTitleSpan(after);
    // Any mention there is title text: a plain name, and a repository URL the title quotes as well.
    const inTitle = (m: RepoMention) => m.start >= titleFrom && m.start < titleTo;
    const nearest = [...ctx.line].sort((a, b) => distance(a) - distance(b));
    const named = async (mentions: readonly RepoMention[]) => {
        for (const mention of mentions) {
            const project = await mentionProject(ctx, mention);

            if (project) {
                return project.kind === "github"
                    ? { project, why: "the nearest repository the reply names" }
                    : ("gitlab" as const);
            }
        }

        return undefined;
    };
    const outside = await named([
        ...(head ? [head] : []),
        ...nearest.filter((m) => m !== head && !inTitle(m)),
        ...earlier,
    ]);

    if (outside) {
        return outside === "gitlab" ? undefined : outside;
    }

    const candidates = workedProjects(ctx);
    const titleNamed = async () => {
        const found = await named(nearest.filter(inTitle));
        return found === "gitlab" ? undefined : found;
    };

    if (candidates.length < 2) {
        return (
            (await titleNamed()) ??
            (ctx.project?.kind === "github" ? { project: ctx.project, why: "the session's checkout" } : undefined)
        );
    }

    // Several checkouts and no word of the reply picks one: the PR lookup is the evidence.
    const looked = await Promise.all(
        candidates.map(async (project) => ({ project, pr: await pullRequest(ctx, project, String(n)) }))
    );
    const found = looked.flatMap(({ project, pr }) => (pr ? [{ project, pr }] : []));
    // A lookup that failed (network, auth, a timeout) is not "no such PR": its title could match too, so a unique
    // match among the others proves nothing until it answers.
    const unknown = looked.filter(({ pr }) => pr === undefined).map(({ project }) => project.path);
    const titled = found.filter((hit) => writtenTitleMatches(after, hit.pr.title));

    if (titled.length === 1 && titled[0] && unknown.length === 0) {
        return { project: titled[0].project, why: "its title there matches the title the reply wrote" };
    }

    const byTitleName = unknown.length === 0 && titled.length === 0 ? await titleNamed() : undefined;

    if (byTitleName) {
        return byTitleName;
    }

    ctx.log.push({
        kind: "pr-unsure",
        token: `#${n}`,
        candidates: candidates.map((project) => project.path),
        withPr: found.map((hit) => hit.project.path),
        ...(unknown.length > 0 ? { lookupFailed: unknown } : {}),
        titleWritten: !writtenTitles(after).next().done,
    });

    return undefined;
}

/** The repository and number a PR token (`#12`, `web#12`, `acme/web#12`) means, and why. */
async function prTarget(
    ctx: LinkContext,
    token: string,
    { at, after }: { at: number; after: string }
): Promise<{ project: ForgeProject; number: string; why: string; certain?: boolean } | undefined> {
    const [, owner, name, written] = new RegExp(`^${QUALIFIED_PR.source}$`).exec(token) ?? [];

    if (name && written) {
        const project = owner
            ? { kind: "github" as const, host: githubHost(ctx), path: `${owner}/${name}` }
            : projectNamed(name, knownProjects(ctx));

        if (project) {
            return ownerGuesses.has(project)
                ? { project, number: written, why: OWNER_GUESS }
                : { project, number: written, why: "written at the number", certain: true };
        }

        // `shop#15` with no known `shop`: gh finding the PR under the checkout's owner does not show the reply meant it.
        const guess = sameOwner(name, ctx.project);

        if (!guess) {
            return undefined;
        }

        ownerGuesses.add(guess);

        return { project: guess, number: written, why: OWNER_GUESS };
    }

    const n = token.slice(1);
    const found = await prRepo(ctx, Number(n), { at, after });

    return found ? { ...found, number: n } : undefined;
}

function freshPullRequest(held: unknown, key: string): { at: number; pr: PullRequest | null } | undefined {
    if (!isRecord(held) || held.key !== key || typeof held.at !== "number") {
        return undefined;
    }

    const pr =
        isRecord(held.pr) && typeof held.pr.title === "string" && typeof held.pr.url === "string"
            ? { title: held.pr.title, url: held.pr.url }
            : held.pr === null
              ? null
              : undefined;

    if (pr === undefined || Date.now() - held.at >= (pr ? PR_FOUND_TTL_MS : PR_MISSING_TTL_MS)) {
        return undefined;
    }

    return { at: held.at, pr };
}

/**
 * The PR's title and URL from `tools github pr` or `gh`; null for a number that is no PR of that repository. Every
 * session on this Mac shares the answer through `<agents>/mods-state/pull-requests/<host_owner_repo_n>.json`: a PR for 6 hours, a number
 * with no PR for 10 minutes. A failed `gh` (network, auth, timeout) is neither kept nor shared, and answers undefined,
 * so a caller can tell "no such PR" (null) from "not known now".
 */
async function pullRequest(
    ctx: LinkContext,
    project: ForgeProject,
    n: string
): Promise<PullRequest | null | undefined> {
    if (project.kind !== "github") {
        return null;
    }

    const repo = project.host === "github.com" ? project.path : `${project.host}/${project.path}`;
    const key = `${project.host}/${project.path}#${n}`;
    const inMemory = freshPullRequest(pullRequests.has(key) ? { key, ...pullRequests.get(key) } : undefined, key);

    if (inMemory) {
        return inMemory.pr;
    }

    const dir = await agentsDir(ctx.host);
    const file = dir ? `${dir}/mods-state/pull-requests/${key.replace(/[^\w.-]+/g, "_")}.json` : undefined;
    const text = file ? await ctx.host.read(file).catch(() => undefined) : undefined;
    let shared: { at: number; pr: PullRequest | null } | undefined;

    try {
        shared = freshPullRequest(text ? JSON.parse(text) : undefined, key);
    } catch {
        // A file another session is writing: ask gh.
    }

    if (shared) {
        pullRequests.set(key, shared);
        return shared.pr;
    }

    // With the GenesisTools CLI, `tools github pr --include` answers from the cache every tool on this Mac shares
    // (asked for at most the miss TTL, since this file already keeps a found PR longer); without it, gh.
    let useTools = ctx.probe.tools && !prIncludeMissing;
    const gh = ["gh", "pr", "view", n, "--repo", repo, "--json", "title,url"];
    const argv = useTools
        ? ["tools", "github", "pr", n, "--repo", repo, "--include", "title,url", "--max-cache-age", PR_MISSING_TTL_S]
        : gh;
    let run = await ctx.host.run(argv, { timeoutMs: 15_000 }).catch(() => undefined);

    if (useTools && cliLacks(run)) {
        prIncludeMissing = true;
        useTools = false;
        run = await ctx.host.run(gh, { timeoutMs: 15_000 }).catch(() => undefined);
    }

    // A run that timed out, could not start, or failed for another reason than "no such PR" (network, auth) is
    // asked again on the next reply instead of keeping the number unlinked for the whole session.
    if (
        !run ||
        (run.exitCode !== 0 &&
            (useTools || !/no pull requests? found|could not resolve to a pull ?request/i.test(run.stderr)))
    ) {
        return undefined;
    }

    let found: PullRequest | null = null;

    try {
        const answer: unknown = run.exitCode === 0 ? JSON.parse(run.stdout) : undefined;
        // `tools github pr --include` prints `{ pr }`, with `pr: null` for a number that is no PR.
        const parsed: unknown = useTools && isRecord(answer) ? answer.pr : answer;

        if (isRecord(parsed) && typeof parsed.title === "string" && typeof parsed.url === "string") {
            found = { title: parsed.title.replace(/^Draft: /, ""), url: parsed.url };
        }
    } catch {
        return undefined;
    }

    const at = Date.now();
    pullRequests.set(key, { at, pr: found });

    if (file) {
        await ctx.host.write(file, JSON.stringify({ key, at, pr: found })).catch(() => undefined);
    }

    return found;
}

async function isCommit(ctx: LinkContext, sha: string): Promise<boolean> {
    if (!ctx.root) {
        return false;
    }

    const key = `${ctx.root}|${sha}`;
    const held = commits.get(key);

    if (held !== undefined) {
        return held;
    }

    const run = await ctx.host
        .run(["git", "-C", ctx.root, "cat-file", "-t", sha], { timeoutMs: 3_000 })
        .catch(() => undefined);

    // A timed-out lookup (a busy machine) is no answer: keep it out of the cache.
    if (!run) {
        return false;
    }

    const yes = run.exitCode === 0 && run.stdout.trim() === "commit";
    commits.set(key, yes);

    return yes;
}

/**
 * Links the paths, decisions, PR numbers and commits of one stretch of plain text (no link, URL or code span in it).
 * `offset`: where the stretch starts in its line, which the repository mentions of `ctx.line` count from.
 */
async function linkPlain(ctx: LinkContext, text: string, offset: number): Promise<string> {
    let out = "";
    let at = 0;
    const hits: { start: number; end: number; kind: "path" | "sha" | "decision" | "pr" | "work"; token: string }[] = [];

    for (const match of text.matchAll(DECISION)) {
        hits.push({
            start: match.index ?? 0,
            end: (match.index ?? 0) + match[0].length,
            kind: "decision",
            token: match[0],
        });
    }

    for (const match of text.matchAll(PATH)) {
        hits.push({
            start: match.index ?? 0,
            end: (match.index ?? 0) + match[0].length,
            kind: "path",
            token: match[0],
        });
    }

    for (const match of [...text.matchAll(PR), ...text.matchAll(QUALIFIED_PR)]) {
        hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, kind: "pr", token: match[0] });
    }

    for (const match of text.matchAll(WORK_ITEM)) {
        hits.push({
            start: match.index ?? 0,
            end: (match.index ?? 0) + match[0].length,
            kind: "work",
            token: match[0],
        });
    }

    for (const match of text.matchAll(COMMIT)) {
        hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, kind: "sha", token: match[0] });
    }

    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    const emails = [...text.matchAll(EMAIL)].map((match) => ({
        start: match.index ?? 0,
        end: (match.index ?? 0) + match[0].length,
    }));

    for (const hit of hits) {
        // A path that only holds an address (`Drive-alice@example.com/notes.md`) reaches past it and stays a path.
        if (hit.start < at || emails.some((email) => hit.start >= email.start && hit.end <= email.end)) {
            continue;
        }

        let replacement: string | undefined;
        let because: Record<string, string> = {};
        let start = hit.start;
        let end = hit.end;

        if (hit.kind === "pr") {
            const after = ctx.lineText !== undefined ? ctx.lineText.slice(offset + end) : text.slice(end);
            const target = await prTarget(ctx, hit.token, { at: offset + hit.start, after });
            const pr = target ? await pullRequest(ctx, target.project, target.number) : null;

            if (target && pr) {
                // The rule: a PR's label carries its title, unless the reply already writes it after the number.
                const titled = text.slice(end, end + 2) === " (";
                const title = pr.title.replace(/[\\[\]]/g, "\\$&");
                replacement = `[${titled ? hit.token : `${hit.token} (${title})`}](${pr.url})`;
                because = { repo: target.project.path, why: target.why };

                // A repository `gh` confirmed (`web#12` guessed as acme/web) is known from now on, for later numbers.
                if (!knownProjects(ctx).some((project) => project.path === target.project.path)) {
                    ctx.named.push(target.project);
                }

                linkedPullRequests.set(`${target.project.path}#${target.number}`, {
                    token: hit.token,
                    repo: target.project.path,
                    number: target.number,
                    why: target.why,
                    url: pr.url,
                    certain: target.certain === true,
                });
            }
        } else if (hit.kind === "work") {
            const link = workItemLink(ctx.probe, hit.token);

            if (link) {
                replacement = `[${hit.token}](${link})`;
            }
        } else if (hit.kind === "decision") {
            const n = Number(/\d+/.exec(hit.token)?.[0]);

            const link = ctx.askedBefore.has(n) ? decisionLink(ctx.probe, ctx.sessionId, n) : undefined;

            if (link) {
                replacement = `[${hit.token}](${link})`;
            }
        } else if (hit.kind === "sha") {
            const ends = hit.token.split("..");
            const root = ctx.root;
            const known = root ? (await Promise.all(ends.map((end) => isCommit(ctx, end)))).every(Boolean) : false;
            const link =
                root && known
                    ? await commitLink({
                          host: ctx.host,
                          probe: ctx.probe,
                          root,
                          project: ctx.project,
                          spec: hit.token,
                      })
                    : undefined;

            if (link) {
                const bold = text.slice(start - 2, start) === "**" && text.slice(end, end + 2) === "**";
                start = bold ? start - 2 : start;
                end = bold ? end + 2 : end;
                const label = bold ? `**${hit.token}**` : hit.token;
                replacement = `[${label}](${link})`;
            }
        } else {
            const token = hit.token.replace(/[.,:;!?]+$/, "");
            end = hit.start + token.length;
            const found = await resolve(ctx, token);

            const target =
                "path" in found ? targetFor(ctx.probe, found.path, found.kind, found.line, found.end) : undefined;

            if (target) {
                replacement = `[${token}](${target})`;
            } else if ("path" in found) {
                ctx.log.push({ kind: "miss", token, reason: "this Mac opens no link to it" });
            } else if (token.includes("/") || ANY_EXT.has(extOf(token.replace(/:\d+(-\d+)?$/, "")))) {
                ctx.log.push({ kind: "miss", token, reason: found.reason });
            }
        }

        if (replacement === undefined) {
            continue;
        }

        ctx.log.push({ kind: hit.kind, token: text.slice(start, end), link: replacement, ...because });
        out += text.slice(at, start) + replacement;
        at = end;
    }

    return out + text.slice(at);
}

/** One line of reply text with its candidates linked; links, URLs and code spans that do not resolve stay. */
export async function linkLine(ctx: LinkContext, line: string): Promise<string> {
    let out = "";
    let at = 0;
    const known = knownProjects({ ...ctx, line: [] });
    ctx.line = [...mentionsIn(line, githubHost(ctx)), ...namesIn(line, known)].sort((a, b) => a.start - b.start);
    // A period inside the title written after a number ends no sentence: "Toolbox #923 (fix API. Keep state), #930".
    const titles = [...line.matchAll(/#\d{1,6}\b/g)].map((match) => {
        const from = (match.index ?? 0) + match[0].length;
        return { from, to: from + writtenTitleSpan(line.slice(from)) };
    });
    const ends = [...line.matchAll(/[.!?;](?=\s|$)/g)]
        .map((match) => match.index ?? 0)
        .filter((end) => !titles.some(({ from, to }) => end > from && end < to));
    ctx.sentenceAt = (at) => ends.filter((end) => end < at).length;
    ctx.lineText = line;

    for (const match of line.matchAll(PROTECTED)) {
        const start = match.index ?? 0;
        out += await linkPlain(ctx, line.slice(at, start), at);
        at = start + match[0].length;

        const written = match[1] ?? match[2];
        const url = match[1] ? /\]\(([^)\s]*)\)$/.exec(match[1])?.[1] : match[2];
        const checked = written && url ? checkHubLink(url) : undefined;

        if (written && url && checked && checked.problems.length > 0) {
            const fixed = written.replace(url, checked.url);
            ctx.log.push({ kind: "bad-hub-link", token: written, problems: checked.problems, link: fixed });
            out += fixed;
            continue;
        }

        const code = match[3];

        if (code) {
            const inner = code.slice(1, -1).trim();
            const found = /\s/.test(inner) ? { reason: "code with spaces" } : await resolve(ctx, inner);

            const target =
                "path" in found ? targetFor(ctx.probe, found.path, found.kind, found.line, found.end) : undefined;

            if (target) {
                const link = `[${inner}](${target})`;
                ctx.log.push({ kind: "code-path", token: code, link });
                out += link;
                continue;
            }
        }

        out += match[0];
    }

    out += await linkPlain(ctx, line.slice(at), at);
    // The next lines of the reply look up to what this one named; a plain repository name speaks for its line alone.
    ctx.above.push(...ctx.line.filter((mention) => !mention.byName));

    return out;
}

/**
 * What the session's earlier messages say, kept between model steps: each step scans only the messages added since
 * the last one, where the whole history was scanned on every step before. A history that changed below the scanned
 * part (a compaction, a rewind) is scanned again from the start.
 */
interface HistoryScan {
    sessionId: string;
    githubHost: string;
    count: number;
    first: string | undefined;
    last: string | undefined;
    askedBefore: Set<number>;
    linked: Map<number, ForgeProject>;
    named: Map<string, ForgeProject>;
}

let historyScan: HistoryScan | undefined;

function scanHistory(
    messages: readonly { role: string; text: string }[],
    sessionId: string,
    githubHost: string
): HistoryScan {
    const held = historyScan;
    const kept =
        held !== undefined &&
        held.sessionId === sessionId &&
        held.githubHost === githubHost &&
        held.count <= messages.length &&
        messages[0]?.text === held.first &&
        messages[held.count - 1]?.text === held.last;
    const scan: HistoryScan = kept
        ? held
        : {
              sessionId,
              githubHost,
              count: 0,
              first: undefined,
              last: undefined,
              askedBefore: new Set(),
              linked: new Map(),
              named: new Map(),
          };
    const added = messages.slice(scan.count);

    for (const message of added) {
        if (message.role !== "assistant") {
            continue;
        }

        for (const match of message.text.matchAll(/(^|[^[])❓\s*\**\s*DECISION\s+(\d+)/gm)) {
            scan.askedBefore.add(Number(match[2]));
        }
    }

    addSessionRepos(
        scan,
        added.map((message) => message.text),
        githubHost
    );
    scan.count = messages.length;
    scan.first = messages[0]?.text;
    scan.last = messages[messages.length - 1]?.text;
    historyScan = scan;

    return scan;
}

/** `messageCount`: the messages the request carried; later ones are this reply itself, which asks nothing earlier. */
async function contextOf(host: Host, messageCount: number): Promise<LinkContext> {
    const home = (await host.env("HOME")) ?? "";
    const cwd = await host.cwd();
    const sessionId = await host.sessionId();
    const { root, project } = await checkoutOf(host, cwd);
    const repo = project?.path;
    const messages = (await timedPart(host, "links.messages", sessionMessages(host))).slice(0, messageCount);
    const scan = scanHistory(messages, sessionId, project?.kind === "github" ? project.host : "github.com");
    const askedBefore = new Set(scan.askedBefore);
    const linked = new Map(scan.linked);
    const named = [...scan.named.values()];
    // The checkouts the git band already keeps for this session; each root's origin is read once per module load.
    // Every root the ledger keeps: a cut here could hide the one checkout of a second repository.
    const touches = await sessionCheckouts(host).catch(() => []);
    // Every root the ledger keeps, read at once: a cut here could hide the one checkout of a second repository.
    const worked = (await Promise.all(touches.map((touch) => projectOfPath(host, touch.root, home)))).filter(
        (touched): touched is ForgeProject => touched !== undefined
    );

    return {
        host,
        home,
        cwd,
        root,
        repo,
        project,
        linked,
        named,
        worked,
        above: [],
        line: [],
        sessionId,
        askedBefore,
        probe: await genesisProbe(host),
        log: [],
    };
}

/** Notes the absolute paths a tool call names, so a bare file name in a later reply finds its one path. */
export function rememberToolPaths(input: unknown): void {
    if (isRecord(input)) {
        remember(input.file_path);
        remember(input.notebook_path);
        remember(input.path);

        if (typeof input.command === "string") {
            for (const match of input.command.matchAll(/(?:^|[\s'"=])(\/(?:Users|tmp|private)\/[^\s'"|;&)]+)/g)) {
                remember(match[1]);
            }
        }
    }
}

/** A Markdown fence line: its run of three or more backticks or tildes, and whether nothing but spaces follows it. */
function fenceOf(line: string): { run: string; bare: boolean } | undefined {
    const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r?\n$/, ""));

    return match?.[1] ? { run: match[1], bare: !match[2]?.trim() } : undefined;
}

/** Whether a fence line closes the block `open` began: the same character, at least as long, and no info string. */
function closes(fence: { run: string; bare: boolean }, open: string): boolean {
    return fence.bare && fence.run[0] === open[0] && fence.run.length >= open.length;
}

/** The turn.step stage of the main loop: reply text passes line by line, each line linked (see `linkLine`). */
export async function* linksStep(
    host: Host,
    e: TurnStepInput,
    stream: HookStream<TurnStepChunk, TurnStepResult | undefined>
): AsyncGenerator<TurnStepChunk, TurnStepResult | undefined> {
    {
        let ctx: LinkContext | undefined;
        const lines = new Map<number, string>();
        /** The fence each open code block began with, per text block: its character and length. */
        const fenced = new Map<number, string>();
        let answer = "";
        let changed = false;

        async function* emit(index: number, line: string): AsyncGenerator<TurnStepChunk> {
            const fence = fenceOf(line);
            const open = fenced.get(index);

            if (fence && (open === undefined || closes(fence, open))) {
                if (open === undefined) {
                    fenced.set(index, fence.run);
                } else {
                    fenced.delete(index);
                }

                answer += line;
                yield { kind: "text", index, text: line };
                return;
            }

            if (fenced.has(index) || !line.trim()) {
                answer += line;
                yield { kind: "text", index, text: line };
                return;
            }

            ctx ??= await contextOf(host, e.messageCount);
            const linked = await linkLine(ctx, line);
            changed ||= linked !== line;
            answer += linked;
            yield { kind: "text", index, text: linked };
        }

        async function* flush(): AsyncGenerator<TurnStepChunk> {
            for (const [index, rest] of lines) {
                if (rest) {
                    yield* emit(index, rest);
                }
            }

            lines.clear();
        }

        for await (const chunk of stream) {
            if (chunk.kind !== "text") {
                yield* flush();
                yield chunk;
                continue;
            }

            let held = (lines.get(chunk.index) ?? "") + chunk.text;
            let newline = held.indexOf("\n");

            while (newline !== -1) {
                yield* emit(chunk.index, held.slice(0, newline + 1));
                held = held.slice(newline + 1);
                newline = held.indexOf("\n");
            }

            lines.set(chunk.index, held);
        }

        yield* flush();

        if (ctx && ctx.log.length > 0) {
            // What the mod changed in a reply is always logged, not as a reading: it is one line per changed message,
            // and it is the only record of a link the person later finds wrong.
            const readings = ctx.log.filter((item) => item.kind === "miss" || item.kind === "pr-unsure");
            const modifications = ctx.log.filter((item) => item.kind !== "miss" && item.kind !== "pr-unsure");
            const context = { session: ctx.sessionId, turn: e.turnId, step: e.index };
            if (modifications.length) {
                await logMod(host, "links", { ...context, items: modifications });
            }
            if (readings.length) {
                await logReading(host, "links", { ...context, items: readings });
            }
        }

        // The recorded answer carries the links too, so a hook above and the transcript read what was shown.
        const result: TurnStepResult | undefined = await stream.result;

        return result && changed ? { ...result, answer } : result;
    }
}
