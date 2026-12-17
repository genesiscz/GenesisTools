import { createHash } from "node:crypto";
import {
    type GitLabDiff,
    getProject,
    normalizeHost,
    type ProjectApi,
    projectBase,
    restGetPaginated,
} from "@app/gitlab/lib/client";
import { isJudged, type JudgementItem, type Judgements } from "@app/gitlab/lib/judgements";
import type { CheckProblem } from "@app/gitlab/lib/judgements-check";

export type FixLinkLabel = "fixed" | "test";

export interface FixLinkInput {
    host: string;
    project: string;
    iid: number;
    sha: string;
    path: string;
    label: FixLinkLabel;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/** encodeURIComponent leaves `(` and `)` alone, and an unmatched `)` ends a Markdown link's destination. */
const markdownSafe = (text: string): string => encodeURIComponent(text).replace(/\(/g, "%28").replace(/\)/g, "%29");

export function fixLink(input: FixLinkInput): string {
    if (!FULL_SHA.test(input.sha)) {
        throw new Error(`A fix link needs the full 40-character sha, got "${input.sha}"`);
    }

    const project = input.project.replace(/^\/+|\/+$/g, "");
    const mr = `${normalizeHost(input.host)}/${project}/-/merge_requests/${input.iid}`;
    // GitLab names a file's block on the diffs page by the sha1 of its path.
    const anchor = createHash("sha1").update(input.path).digest("hex");
    const url = `${mr}/diffs?commit_id=${input.sha}&file_path=${markdownSafe(input.path)}#${anchor}`;

    return `<sup>[[${input.label}](${url})]</sup>`;
}

// ─── tokens ────────────────────────────────────────────────────────────────────

const TOKEN = /\{\{\s*(?:fixed|test)(?=[\s}])[^}]*\}\}/g;
// A path may hold spaces: it runs to the optional @sha and the closing braces.
const TOKEN_PARTS = /^\{\{\s*(fixed|test)\s+([^\s{}][^{}\r\n]*?)(?:@([0-9a-fA-F]{4,40}))?\s*\}\}$/;

const TOKEN_FORMS = "write {{fixed <repo path>}}, {{test <repo path>}} or {{fixed <repo path>@<sha>}}";

export interface FixToken {
    label: FixLinkLabel;
    path: string;
    sha: string | null;
}

export interface FixTokenMatch {
    text: string;
    index: number;
    token: FixToken | null;
}

export function findFixTokens(text: string): FixTokenMatch[] {
    return [...text.matchAll(TOKEN)].map((match) => {
        const parts = TOKEN_PARTS.exec(match[0]);

        return {
            text: match[0],
            index: match.index ?? 0,
            token: parts
                ? { label: parts[1] === "test" ? "test" : "fixed", path: parts[2], sha: parts[3] ?? null }
                : null,
        };
    });
}

// ─── which commit ──────────────────────────────────────────────────────────────

export interface MrCommitSource {
    commitsNewestFirst: readonly string[];
    changedPaths(sha: string): Promise<ReadonlySet<string>>;
}

export interface FixLinkContext {
    host: string;
    project: string;
    iid: number;
    source: MrCommitSource;
}

const CHUNK = 6;

export async function resolveFixCommit(input: {
    source: MrCommitSource;
    iid: number;
    path: string;
    sha: string | null;
}): Promise<{ sha: string } | { error: string }> {
    const { source, iid, path } = input;

    if (input.sha) {
        const wanted = input.sha.toLowerCase();
        const matches = source.commitsNewestFirst.filter((sha) => sha.startsWith(wanted));

        if (matches.length === 0) {
            return { error: `${input.sha} is not a commit of !${iid} (merge commits are not counted)` };
        }

        if (matches.length > 1) {
            return {
                error: `${input.sha} matches ${matches.length} commits of !${iid} (${matches.map((sha) => sha.slice(0, 10)).join(", ")}); write more of the sha`,
            };
        }

        if (!(await source.changedPaths(matches[0])).has(path)) {
            return { error: `${path} is not changed in commit ${matches[0].slice(0, 10)} of !${iid}` };
        }

        return { sha: matches[0] };
    }

    for (let from = 0; from < source.commitsNewestFirst.length; from += CHUNK) {
        const chunk = source.commitsNewestFirst.slice(from, from + CHUNK);
        const changed = await Promise.all(chunk.map((sha) => source.changedPaths(sha)));
        const hit = changed.findIndex((paths) => paths.has(path));

        if (hit !== -1) {
            return { sha: chunk[hit] };
        }
    }

    return { error: `${path} is changed in no commit of !${iid}; write the path from the repository root` };
}

export async function fixLinkFor(
    ctx: FixLinkContext,
    wanted: { path: string; sha: string | null; label: FixLinkLabel }
): Promise<{ link: string } | { error: string }> {
    const found = await resolveFixCommit({ source: ctx.source, iid: ctx.iid, path: wanted.path, sha: wanted.sha });

    if ("error" in found) {
        return found;
    }

    return {
        link: fixLink({
            host: ctx.host,
            project: ctx.project,
            iid: ctx.iid,
            sha: found.sha,
            path: wanted.path,
            label: wanted.label,
        }),
    };
}

export async function expandFixLinks(
    text: string,
    ctx: FixLinkContext
): Promise<{ text: string; errors: { index: number; message: string }[] }> {
    const found = findFixTokens(text);
    const results = await Promise.all(
        found.map((match) =>
            match.token ? fixLinkFor(ctx, match.token) : Promise.resolve({ error: `not a fix link; ${TOKEN_FORMS}` })
        )
    );
    const errors: { index: number; message: string }[] = [];
    let expanded = "";
    let at = 0;

    found.forEach((match, index) => {
        const result = results[index];
        expanded += text.slice(at, match.index);

        if ("error" in result) {
            errors.push({ index: match.index, message: `${match.text}: ${result.error}` });
            expanded += match.text;
        } else {
            expanded += result.link;
        }

        at = match.index + match.text.length;
    });

    return { text: expanded + text.slice(at), errors };
}

// ─── judgements file ───────────────────────────────────────────────────────────

const hasTokens = (item: JudgementItem): boolean =>
    isJudged(item) && [...item.fences.values()].some((text) => findFixTokens(text).length > 0);

export async function expandJudgementsFixLinks(
    judgements: Judgements,
    load: () => Promise<FixLinkContext>
): Promise<{ judgements: Judgements; problems: CheckProblem[] }> {
    if (!judgements.items.some(hasTokens)) {
        return { judgements, problems: [] };
    }

    const ctx = await load();
    const problems: CheckProblem[] = [];
    const items: JudgementItem[] = [];

    for (const item of judgements.items) {
        if (!hasTokens(item)) {
            items.push(item);
            continue;
        }

        const fences = new Map<string, string>();

        for (const [field, text] of item.fences) {
            const expanded = await expandFixLinks(text, ctx);
            fences.set(field, expanded.text);

            const start = item.fenceLines?.get(field);

            for (const error of expanded.errors) {
                const line =
                    start === undefined ? item.line : start + text.slice(0, error.index).split("\n").length - 1;
                problems.push({ id: item.id, line, message: `${field}: ${error.message}` });
            }
        }

        items.push({ ...item, fences });
    }

    return { judgements: { ...judgements, items }, problems };
}

// ─── wrong hand-made forms ─────────────────────────────────────────────────────

const WIKI_FORM = /\[\[(?:fixed|test)\]\]\(/i;
// The destination, then an optional Markdown title ("t", 't' or (t)) before the closing parenthesis.
const LABELLED_LINK = /\[(?:fixed|test)\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/gi;
const BARE_COMMIT_PAGE = /\/-\/commits?\/[0-9a-f]{4,40}\/?(?:[?#]\S*)?$/i;

export function wrongFixLinkForms(text: string): string[] {
    const problems: string[] = [];

    if (WIKI_FORM.test(text)) {
        problems.push(
            `"[[fixed]](" and "[[test]](" are a wiki link in GitLab and show the URL as plain text; ${TOKEN_FORMS}`
        );
    }

    for (const match of text.matchAll(LABELLED_LINK)) {
        if (BARE_COMMIT_PAGE.test(match[1])) {
            problems.push(
                `a link labelled fixed or test points at a bare commit page (${match[1]}); write {{fixed <repo path>}} for the MR diff of one file at that commit`
            );
        }
    }

    return problems;
}

// ─── the MR's commits ──────────────────────────────────────────────────────────

interface RawMrCommit {
    id: string;
    parent_ids: string[];
}

export async function loadMrCommitSource(api: ProjectApi, iid: number): Promise<MrCommitSource> {
    // GitLab lists an MR's commits newest first. A merge commit's diff holds what it merged in, so it never counts as a fix.
    const raw = await restGetPaginated<RawMrCommit>(api, `${projectBase(api)}/merge_requests/${iid}/commits`);
    const loaded = new Map<string, Promise<ReadonlySet<string>>>();

    return {
        commitsNewestFirst: raw.filter((commit) => commit.parent_ids.length < 2).map((commit) => commit.id),
        changedPaths: (sha) => {
            const known = loaded.get(sha);

            if (known) {
                return known;
            }

            const paths = restGetPaginated<GitLabDiff>(api, `${projectBase(api)}/repository/commits/${sha}/diff`).then(
                (diffs): ReadonlySet<string> => new Set(diffs.map((diff) => diff.new_path))
            );
            loaded.set(sha, paths);

            return paths;
        },
    };
}

export async function loadFixLinkContext(api: ProjectApi, iid: number): Promise<FixLinkContext> {
    // A numeric --project names the project for the API only; a link a browser opens needs its namespace path.
    const [project, source] = await Promise.all([
        /^\d+$/.test(api.project)
            ? getProject(api, api.project).then((found) => found.path_with_namespace)
            : api.project,
        loadMrCommitSource(api, iid),
    ]);

    return { host: api.host, project, iid, source };
}
