import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { release } from "node:os";
import { maxEmbedChars } from "@genesiscz/utils/ai/local/descriptors";
import { AIDarwinKitProvider } from "@genesiscz/utils/ai/providers/AIDarwinKitProvider";
import type { AIEmbeddingProvider } from "@genesiscz/utils/ai/types";
import type { RankedIssueSearchType, SearchCommandOptions, SearchResult } from "@genesiscz/utils/github/types";
import { parseRepo } from "@genesiscz/utils/github/url-parser";
import { logger } from "@genesiscz/utils/logger";
import { SearchEngine } from "@genesiscz/utils/search/drivers/sqlite-fts5";
import { ensureExtensionCapableSQLite, loadSqliteVec } from "@genesiscz/utils/search/stores/sqlite-vec-loader";
import { SqliteVecVectorStore } from "@genesiscz/utils/search/stores/sqlite-vec-store";
import { SqliteVectorStore } from "@genesiscz/utils/search/stores/sqlite-vector-store";
import {
    type CachedIssueVector,
    githubCachePath,
    type IssueVectorModel,
    initSchema,
    readIssueVectors,
    storeIssueVector,
} from "./cache";

function localQuery(query: string, options: SearchCommandOptions) {
    if (
        options.type === "repo" ||
        options.advanced ||
        options.legacy ||
        options.language ||
        options.minStars !== undefined ||
        options.sort
    ) {
        throw new Error(
            "Local issue search ranks cached issues and PRs by relevance. Choose keyword search for repository search, backend selection, stars, language or explicit sorting."
        );
    }
    const clauses = ["i.state IN ('open','closed')"];
    const params: Array<string | number> = [];
    const addRepo = (repo: string) => {
        const parsed = parseRepo(repo);
        if (!parsed) {
            throw new Error(`Invalid repository "${repo}". Use owner/repo.`);
        }
        clauses.push("r.owner = ? COLLATE NOCASE AND r.name = ? COLLATE NOCASE");
        params.push(parsed.owner, parsed.repo);
    };
    const addKind = (kind: string) => {
        if (kind === "all") {
            return;
        }
        if (kind !== "issue" && kind !== "pr") {
            throw new Error("Choose issue, pr or all.");
        }
        clauses.push("i.type = ?");
        params.push(kind);
    };
    const addState = (state: string) => {
        if (state === "all") {
            return;
        }
        if (state !== "open" && state !== "closed") {
            throw new Error("Choose open, closed or all.");
        }
        clauses.push("i.state = ?");
        params.push(state);
    };
    const minimum = (value: number) => {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new Error("Reaction thresholds must be nonnegative integers.");
        }
        return value;
    };
    let minReactions = options.minReactions;
    if (options.repo) {
        addRepo(options.repo);
    }
    if (options.type) {
        addKind(options.type);
    }
    if (options.state) {
        addState(options.state);
    }
    const terms: string[] = [];
    for (const token of query.match(/"[^"]*"|\S+/g) ?? []) {
        const qualifier = /^([\w-]+):(.+)$/.exec(token);
        if (!qualifier) {
            terms.push(token.replace(/^"|"$/g, ""));
            continue;
        }
        const [, key, value] = qualifier;
        if (key === "repo") {
            addRepo(value);
        } else if (key === "state" || (key === "is" && (value === "open" || value === "closed"))) {
            addState(value);
        } else if (key === "type" || key === "is") {
            addKind(value);
        } else if (key === "reactions" && /^>=\d+$/.test(value)) {
            minReactions = Math.max(minReactions ?? 0, Number(value.slice(2)));
        } else {
            throw new Error(`Unsupported local qualifier "${token}". Use keyword search for GitHub query syntax.`);
        }
    }
    if (options.minCommentReactions !== undefined) {
        clauses.push("EXISTS (SELECT 1 FROM comments c WHERE c.issue_id=i.id AND c.reaction_count >= ?)");
        params.push(minimum(options.minCommentReactions));
    }
    if (minReactions !== undefined) {
        clauses.push("reactions >= ?");
        params.push(minimum(minReactions));
    }
    const text = terms.join(" ").trim();
    if (!text) {
        throw new Error("Include words to search for alongside the filters.");
    }
    const limit = options.limit ?? 30;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error("Local search --limit must be between 1 and 100.");
    }
    return { text, limit, where: clauses.join(" AND "), params };
}

type CachedHit = Omit<SearchResult, "url" | "source"> & { id: number; body: string };
const MAX_LOCAL_CANDIDATES = 512;
const MAX_CACHED_BODY_CHARS = 16_384;

/** An embedder that names its model: vectors are kept per provider, model and size. */
export type IssueEmbedder = Pick<AIEmbeddingProvider, "type" | "embed" | "isAvailable" | "dimensions"> & {
    readonly model: string;
};

class DarwinKitIssueEmbedder extends AIDarwinKitProvider {
    // macOS ships the sentence model, so an OS update can change it: its vectors are not reused across releases.
    readonly model = `apple-sentence-en-darwin-${release()}`;
}

/**
 * The vectors kept in the GitHub cache. They only save time: when the database cannot be opened, migrated, read or
 * written, the search embeds again and still answers.
 */
function openVectorCache(cachePath: string, model: IssueVectorModel, issueIds: number[]) {
    let db: Database | null = null;
    let stored = new Map<number, CachedIssueVector>();
    const fail = (error: unknown) => {
        logger.warn({ error, cachePath }, "Cannot keep document vectors in the GitHub cache");
        db?.close();
        db = null;
    };

    try {
        db = new Database(cachePath);
        db.run("PRAGMA busy_timeout = 5000");
        // One commit per vector, so an interrupted search keeps its work. A lost last row is only embedded again.
        db.run("PRAGMA synchronous = NORMAL");
        initSchema(db);
        stored = readIssueVectors(db, model, issueIds);
    } catch (error) {
        fail(error);
    }

    return {
        get(issueId: number, textHash: string): Float32Array | null {
            const hit = stored.get(issueId);
            return hit?.textHash === textHash ? hit.vector : null;
        },
        put(issueId: number, textHash: string, vector: Float32Array): void {
            if (!db) {
                return;
            }

            try {
                storeIssueVector(db, model, { issueId, textHash, vector });
            } catch (error) {
                // One failed write ends the writing: a locked database would cost the busy timeout for every issue.
                fail(error);
            }
        },
        close(): void {
            db?.close();
        },
    };
}

export async function searchCachedIssues(
    query: string,
    mode: RankedIssueSearchType,
    options: SearchCommandOptions,
    {
        cachePath = githubCachePath(),
        embedder = new DarwinKitIssueEmbedder(),
    }: { cachePath?: string; embedder?: IssueEmbedder } = {}
): Promise<SearchResult[]> {
    const { text, limit, where, params } = localQuery(query, options);
    if (!existsSync(cachePath)) {
        return [];
    }
    ensureExtensionCapableSQLite();
    const cache = new Database(cachePath, { readonly: true });
    let issues: CachedHit[];
    try {
        // A read-only search can open a cache created before reaction/comment totals were stored.
        const columns = new Set(
            cache
                .query<{ name: string }, []>("PRAGMA table_info(issues)")
                .all()
                .map((row) => row.name)
        );
        if (!columns.size) {
            return [];
        }
        issues = cache
            .query<CachedHit, Array<string | number>>(`
            SELECT i.id, i.number, i.type, i.title, substr(COALESCE(i.body,''), 1, ${MAX_CACHED_BODY_CHARS}) AS body, i.state, i.author,
                   i.created_at AS createdAt, i.updated_at AS updatedAt, r.owner || '/' || r.name AS repo,
                   ${columns.has("comment_total") ? "i.comment_total" : "NULL"} AS comments,
                   ${columns.has("reaction_total") ? "i.reaction_total" : "NULL"} AS reactions
            FROM issues i JOIN repos r ON r.id = i.repo_id WHERE ${where} ORDER BY r.owner, r.name, i.number
            LIMIT ${MAX_LOCAL_CANDIDATES + 1}
        `)
            .all(...params);
    } finally {
        cache.close();
    }
    if (!issues.length) {
        return [];
    }
    if (issues.length > MAX_LOCAL_CANDIDATES) {
        throw new Error(
            `Local search matches over ${MAX_LOCAL_CANDIDATES} cached issues and PRs. Narrow it with --repo, --type, --state or reaction filters.`
        );
    }
    if (!(await embedder.isAvailable())) {
        throw new Error("Local semantic and hybrid search require DarwinKit's on-device sentence embeddings on macOS.");
    }

    const db = new Database(":memory:");
    let vectorCache: ReturnType<typeof openVectorCache> | null = null;
    try {
        const config = { tableName: "issue_search", dimensions: embedder.dimensions };
        const vectors = loadSqliteVec(db) ? new SqliteVecVectorStore(db, config) : new SqliteVectorStore(db, config);
        const engine = SearchEngine.fromDatabase<{ id: string; title: string; body: string }>(db, {
            tableName: config.tableName,
            schema: { idField: "id", textFields: ["title", "body"] },
            vectorStore: vectors,
        });
        const byId = new Map(issues.map((issue) => [String(issue.id), issue]));
        const maxChars = maxEmbedChars("darwinkit");
        const embed = async (value: string) => {
            const { vector } = await embedder.embed(value.slice(0, maxChars), { language: "en" });
            const usable =
                vector.length === embedder.dimensions && vector.every(Number.isFinite) && vector.some((v) => v !== 0);
            return { vector, usable };
        };
        const query = await embed(text);
        if (!query.usable) {
            throw new Error("DarwinKit could not produce a usable English sentence embedding.");
        }

        const queryVector = query.vector;
        vectorCache = openVectorCache(
            cachePath,
            { provider: embedder.type, model: embedder.model, dimensions: embedder.dimensions },
            issues.map((issue) => issue.id)
        );
        let rejected = 0;
        let lastError: unknown;
        for (const [id, issue] of byId) {
            await engine.insert({ id, title: issue.title, body: issue.body });
            // One unusable or refused document must not discard the rest: that issue stays reachable by the keyword arm.
            const documentText = `${issue.title}\n${issue.body}`.slice(0, maxChars);
            const textHash = new Bun.CryptoHasher("sha256").update(documentText).digest("hex");
            const cached = vectorCache.get(issue.id, textHash);

            if (cached) {
                vectors.store(id, cached);
                continue;
            }

            try {
                const document = await embed(documentText);
                if (document.usable) {
                    vectors.store(id, document.vector);
                    vectorCache.put(issue.id, textHash, document.vector);
                }
            } catch (error) {
                rejected += 1;
                lastError = error;
                logger.warn({ error, repo: issue.repo, number: issue.number }, "Could not embed a cached issue");
            }
        }
        // With no keyword arm, an embedder that refused every document would read as "nothing matches".
        if (mode === "semantic" && rejected === byId.size) {
            throw lastError;
        }
        const hits =
            mode === "semantic"
                ? await engine.cosineSearch(queryVector, limit)
                : await engine.rrfHybridSearch({ query: text, queryEmbedding: queryVector, limit });
        logger.debug({ mode, candidates: issues.length, hits: hits.length }, "Ranked locally cached GitHub issues");
        return hits.map(({ doc }) => {
            const issue = byId.get(doc.id);
            if (!issue) {
                throw new Error(`Missing cached issue for search hit ${doc.id}`);
            }
            const { id: _id, body: _body, ...row } = issue;
            return {
                ...row,
                source: `local-${mode}`,
                url: `https://github.com/${row.repo}/${row.type === "pr" ? "pull" : "issues"}/${row.number}`,
            };
        });
    } finally {
        vectorCache?.close();
        db.close();
    }
}
