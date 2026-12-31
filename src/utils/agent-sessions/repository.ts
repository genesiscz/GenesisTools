import type { Database } from "bun:sqlite";
import { isAbsolute, sep } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import type { SessionMetadataRecord } from "./cache-types";
import { unresolvedHistorySourceKey } from "./identity";
import { boundHistoryMetadata } from "./metadata";
import { historyProjectSql } from "./project-scope";
import type { BoundedMetadataField, HistoryMetadataRecord } from "./types";

export interface CachedHistoryMetadata extends SessionMetadataRecord {
    providerId: string;
    sourceKey: string;
    sourceHome: string | null;
    nativeId: string | null;
    parentNativeId: string | null;
    root: string | null;
    projectDirectory: string | null;
    lastTimestamp: string | null;
    archived: boolean;
    resumeMode: "native" | "unsupported";
    identityStatus: "legacy" | "resolved";
    boundedFields: BoundedMetadataField[];
    storageTruncatedFields?: BoundedMetadataField[];
}

export interface HistorySourceSnapshot {
    sourceKey: string;
    providerId: string;
    filePath: string;
    root: string | null;
    metadataRevision: string | null;
    metadataParserVersion: string | null;
    statsRevision: string | null;
    statsInputsRevision?: string | null;
    statisticsStatus: string;
    generation: number;
}

/** The fields the catalog's scope test reads, and nothing else: no titles, prompts or bounded-field lists. */
export type HistoryScopeFacts = Pick<
    CachedHistoryMetadata,
    | "providerId"
    | "sourceKey"
    | "filePath"
    | "root"
    | "sessionId"
    | "nativeId"
    | "isSubagent"
    | "cwd"
    | "project"
    | "projectDirectory"
    | "mtime"
    | "firstTimestamp"
    | "lastTimestamp"
>;

/** The catalog scope terms SQL applies exactly, each as the catalog's scope test applies it to a row. */
export interface HistoryScopeQuery {
    providerId: string;
    excludeAgents?: boolean;
    /** Rows whose file mtime is at or after this epoch ms. */
    mtimeFrom?: number;
    filePaths?: string[];
    /** Rows with exactly this cwd. */
    cwd?: string;
    /** Rows of this project, matched as `historyProjectMatches` matches it. */
    project?: string;
    /** Rows whose session id, native id or source key is none of these. */
    excludeSessions?: string[];
}

interface ScopeFactsRow {
    provider: string;
    source_key: string;
    file_path: string;
    root: string | null;
    session_id: string | null;
    native_id: string | null;
    is_subagent: number;
    cwd: string | null;
    project: string | null;
    project_directory: string | null;
    mtime: number;
    first_timestamp: string | null;
    last_timestamp: string | null;
}

interface MetadataRow {
    source_key: string;
    provider: string;
    source_home: string | null;
    native_id: string | null;
    parent_native_id: string | null;
    root: string | null;
    file_path: string;
    session_id: string | null;
    custom_title: string | null;
    summary: string | null;
    first_prompt: string | null;
    /** Absent when the caller asked for the listing projection. */
    all_user_text?: string | null;
    git_branch: string | null;
    project: string | null;
    cwd: string | null;
    mtime: number;
    first_timestamp: string | null;
    last_timestamp: string | null;
    project_directory: string | null;
    is_subagent: number;
    archived: number;
    resume_mode: string;
    identity_status: string;
    bounded_fields: string;
    storage_truncated_fields: string;
}

interface SourceRow {
    source_key: string;
    provider: string;
    file_path: string;
    root: string | null;
    metadata_revision: string | null;
    metadata_parser_version: string | null;
    stats_revision: string | null;
    stats_inputs_revision: string | null;
    statistics_status: string;
    generation: number;
}

function snapshotFromRow(row: SourceRow): HistorySourceSnapshot {
    return {
        sourceKey: row.source_key,
        providerId: row.provider,
        filePath: row.file_path,
        root: row.root,
        metadataRevision: row.metadata_revision,
        metadataParserVersion: row.metadata_parser_version,
        statsRevision: row.stats_revision,
        statsInputsRevision: row.stats_inputs_revision,
        statisticsStatus: row.statistics_status,
        generation: row.generation,
    };
}

function decodeMetadata(row: MetadataRow): CachedHistoryMetadata {
    return {
        providerId: row.provider,
        sourceKey: row.source_key,
        sourceHome: row.source_home,
        nativeId: row.native_id,
        parentNativeId: row.parent_native_id,
        root: row.root,
        filePath: row.file_path,
        sessionId: row.session_id,
        customTitle: row.custom_title,
        summary: row.summary,
        firstPrompt: row.first_prompt,
        // Absent when the caller asked for the listing projection. A listing never reads it,
        // and the column is by far the widest: 27 MB across this machine's 12k rows.
        allUserText: row.all_user_text ?? null,
        gitBranch: row.git_branch,
        project: row.project,
        cwd: row.cwd,
        mtime: row.mtime,
        firstTimestamp: row.first_timestamp,
        lastTimestamp: row.last_timestamp,
        projectDirectory: row.project_directory,
        isSubagent: row.is_subagent === 1,
        archived: row.archived === 1,
        resumeMode: row.resume_mode === "native" ? "native" : "unsupported",
        identityStatus: row.identity_status === "resolved" ? "resolved" : "legacy",
        boundedFields: SafeJSON.parse(row.bounded_fields, { strict: true }) as BoundedMetadataField[],
        storageTruncatedFields: SafeJSON.parse(row.storage_truncated_fields, {
            strict: true,
        }) as BoundedMetadataField[],
    };
}

/** SQL's `COALESCE(first_timestamp, '') DESC`: ISO timestamps are ASCII, so code-unit order is SQLite's byte order. */
function byFirstTimestampDesc(a: CachedHistoryMetadata, b: CachedHistoryMetadata): number {
    const left = a.firstTimestamp ?? "";
    const right = b.firstTimestamp ?? "";
    if (left === right) {
        return 0;
    }

    return left < right ? 1 : -1;
}

/** SQL only. Opening a repository neither initializes schema nor discovers sources. */
export class HistoryRepository {
    constructor(private readonly db: Database) {}

    /**
     * `m.*` minus `all_user_text`, read from the schema rather than written out, so a column
     * added later is carried without anyone remembering this list.
     *
     * The column holds up to 20 KB of prose per session and nothing but `search` reads it, so
     * a listing that selects it moves 27 MB off disk on this machine to show a title and a
     * path. Cached per connection; the schema does not change under a live connection.
     */
    private listingColumns?: string;

    private metadataColumns(withUserText: boolean): string {
        if (withUserText) {
            return "m.*";
        }

        if (!this.listingColumns) {
            const names = this.db
                .query<{ name: string }, []>("PRAGMA table_info(session_metadata)")
                .all()
                .map((row) => row.name)
                .filter((name) => name !== "all_user_text");

            this.listingColumns = names.map((name) => `m.${name}`).join(", ");
        }

        return this.listingColumns;
    }

    getSource(sourceKey: string): HistorySourceSnapshot | null {
        const row = this.db.query<SourceRow, [string]>("SELECT * FROM file_index WHERE source_key = ?").get(sourceKey);

        if (row) {
            return snapshotFromRow(row);
        }

        const metadata = this.db
            .query<Pick<MetadataRow, "source_key" | "provider" | "file_path">, [string]>(
                "SELECT source_key, provider, file_path FROM session_metadata WHERE source_key = ?"
            )
            .get(sourceKey);

        return metadata
            ? {
                  sourceKey: metadata.source_key,
                  providerId: metadata.provider,
                  filePath: metadata.file_path,
                  root: null,
                  metadataRevision: null,
                  metadataParserVersion: null,
                  statsRevision: null,
                  statisticsStatus: "unavailable",
                  generation: 0,
              }
            : null;
    }

    listSources(providerId: string): HistorySourceSnapshot[] {
        const rows = this.db
            .query<SourceRow, [string, string]>(`
            SELECT source_key,provider,file_path,root,metadata_revision,metadata_parser_version,
                stats_revision,stats_inputs_revision,statistics_status,generation FROM file_index WHERE provider=?
            UNION ALL
            SELECT m.source_key,m.provider,m.file_path,NULL,NULL,NULL,NULL,NULL,'unavailable',0
                FROM session_metadata m WHERE m.provider=? AND NOT EXISTS (
                    SELECT 1 FROM file_index f WHERE f.source_key=m.source_key
                )
        `)
            .all(providerId, providerId);
        return rows.map(snapshotFromRow);
    }

    /**
     * `listSources` limited to these file paths, through the file_path indexes.
     *
     * A windowed listing refreshes a handful of sources, and reading all 12,811 provider rows to
     * look up four of them cost about 60 ms per read on this machine. The unary `+` keeps the
     * planner off the provider index, which scans every provider row (15 ms for four paths).
     */
    listSourcesForPaths(options: { providerId: string; filePaths: string[] }): HistorySourceSnapshot[] {
        if (options.filePaths.length === 0) {
            return [];
        }

        const paths = SafeJSON.stringify(options.filePaths);
        const rows = this.db
            .query<SourceRow, [string, string, string, string]>(`
            SELECT source_key,provider,file_path,root,metadata_revision,metadata_parser_version,
                stats_revision,stats_inputs_revision,statistics_status,generation FROM file_index
                WHERE +provider=? AND file_path IN (SELECT value FROM json_each(?))
            UNION ALL
            SELECT m.source_key,m.provider,m.file_path,NULL,NULL,NULL,NULL,NULL,'unavailable',0
                FROM session_metadata m WHERE +m.provider=? AND m.file_path IN (SELECT value FROM json_each(?))
                AND NOT EXISTS (SELECT 1 FROM file_index f WHERE f.source_key=m.source_key)
        `)
            .all(options.providerId, paths, options.providerId, paths);
        return rows.map(snapshotFromRow);
    }

    listMetadata(options: {
        providerId: string;
        sourceKeys?: string[];
        filePaths?: string[];
        boundedOnly?: boolean;
        filePath?: string;
        sessionId?: string;
        parentNativeIds?: string[];
        project?: string;
        pathPrefix?: string;
        /** Rows whose file mtime is at or after this epoch ms; served by idx_session_metadata_provider_mtime. */
        mtimeFrom?: number;
        orderBy?: "mtime" | "firstTimestamp";
        limit?: number;
        /**
         * Read `all_user_text` too. Default true, because a search matches on it. A listing
         * passes false and gets `allUserText: null`.
         */
        withUserText?: boolean;
    }): CachedHistoryMetadata[] {
        if (options.sourceKeys?.length === 0 || options.filePaths?.length === 0) {
            return [];
        }

        // One file path is the most selective thing a caller can ask for, but without statistics
        // SQLite plans `provider = ? AND file_path = ?` on the provider+mtime index because it also
        // serves the ORDER BY, and then walks every row of the provider: 8.5 ms per lookup over
        // 12,820 Claude rows, 2.3 s of a content search that looks up ~300 candidates one by one.
        // The unary `+` keeps the provider term off the index choice, so the file_path index wins
        // (0.013 ms). A list of paths as well: 143 paths took 23.6 ms on the provider scan and 0.5 ms here, 5,000 paths
        // 62 ms and 40 ms (30,923 Claude rows, 2026-12-31).
        const byPath = options.filePath !== undefined || options.filePaths !== undefined;
        const clauses = [byPath ? "+m.provider = ?" : "m.provider = ?"];
        const params: Array<string | number> = [options.providerId];

        if (options.sourceKeys?.length === 1) {
            clauses.push("m.source_key = ?");
            params.push(options.sourceKeys[0]);
        } else if (options.sourceKeys) {
            clauses.push(`m.source_key IN (SELECT value FROM json_each(?))`);
            params.push(SafeJSON.stringify(options.sourceKeys));
        }
        if (options.filePaths?.length === 1) {
            clauses.push("m.file_path = ?");
            params.push(options.filePaths[0]);
        } else if (options.filePaths) {
            clauses.push("m.file_path IN (SELECT value FROM json_each(?))");
            params.push(SafeJSON.stringify(options.filePaths));
        }
        if (options.boundedOnly) {
            clauses.push("json_array_length(m.storage_truncated_fields) > 0");
        }
        if (options.filePath !== undefined) {
            clauses.push("m.file_path = ?");
            params.push(options.filePath);
        }
        if (options.sessionId !== undefined) {
            clauses.push("m.session_id = ?");
            params.push(options.sessionId);
        }
        if (options.parentNativeIds) {
            clauses.push("m.parent_native_id IN (SELECT value FROM json_each(?))");
            params.push(SafeJSON.stringify(options.parentNativeIds));
        }
        if (options.project !== undefined) {
            clauses.push("m.project = ?");
            params.push(options.project);
        }
        if (options.pathPrefix !== undefined) {
            clauses.push("m.file_path LIKE ?");
            params.push(`${options.pathPrefix}%`);
        }
        if (options.mtimeFrom !== undefined) {
            clauses.push("m.mtime >= ?");
            params.push(options.mtimeFrom);
        }
        // No index serves the first-timestamp order, so SQLite sorts every matched row whole and spills the sort to
        // temp files past its 2 MB page cache: 3.4 MB of writes per 72-hour hub listing, 145 MB per unbounded one
        // (macOS flagged gt-hub for 2.1 GB of writes in 4.5 h on 2026-11-03). Without a LIMIT every row is read anyway,
        // so the sort runs here; with one, SQLite keeps only the top rows.
        const sortHere = options.orderBy === "firstTimestamp" && options.limit === undefined;
        const order = options.orderBy === "firstTimestamp" ? "COALESCE(m.first_timestamp, '') DESC" : "m.mtime DESC";
        const orderBy = sortHere ? "" : ` ORDER BY ${order}`;
        const limit = options.limit === undefined ? "" : " LIMIT ?";
        if (options.limit !== undefined) {
            params.push(options.limit);
        }

        const metadata = (
            this.db
                .query(`
                    SELECT ${this.metadataColumns(options.withUserText ?? true)}, f.root FROM session_metadata m
                    LEFT JOIN file_index f ON f.source_key = m.source_key
                    WHERE ${clauses.join(" AND ")}${orderBy}${limit}
                `)
                .all(...params) as MetadataRow[]
        ).map(decodeMetadata);
        if (sortHere) {
            metadata.sort(byFirstTimestampDesc);
        }

        return metadata;
    }

    /** The WHERE terms of a scope query, over `session_metadata m` joined to `file_index f`. */
    private scopeWhere(query: HistoryScopeQuery): { clauses: string[]; params: Array<string | number> } {
        // The unary `+` for paths: see `listMetadata`.
        const clauses = [query.filePaths ? "+m.provider = ?" : "m.provider = ?"];
        const params: Array<string | number> = [query.providerId];
        if (query.excludeAgents) {
            clauses.push("m.is_subagent IS NOT 1");
        }

        if (query.filePaths?.length === 1) {
            clauses.push("m.file_path = ?");
            params.push(query.filePaths[0]);
        } else if (query.filePaths) {
            clauses.push("m.file_path IN (SELECT value FROM json_each(?))");
            params.push(SafeJSON.stringify(query.filePaths));
        }

        if (query.mtimeFrom !== undefined) {
            clauses.push("m.mtime >= ?");
            params.push(query.mtimeFrom);
        }

        if (query.cwd !== undefined) {
            clauses.push("m.cwd = ?");
            params.push(query.cwd);
        }

        if (query.project !== undefined) {
            const project = historyProjectSql({ providerId: query.providerId, requested: query.project });
            clauses.push(project.sql);
            params.push(...project.params);
        }

        if (query.excludeSessions?.length) {
            // `IS NOT 1`: a NULL id matches no excluded id, as `===` against null is false.
            const ids = SafeJSON.stringify(query.excludeSessions);
            for (const column of ["m.session_id", "m.native_id", "m.source_key"]) {
                clauses.push(`(${column} IN (SELECT value FROM json_each(?))) IS NOT 1`);
                params.push(ids);
            }
        }

        return { clauses, params };
    }

    /**
     * How many rows of the scope query have a recorded root among `roots`, and how many of those are sub-agents,
     * counted by SQLite: no row is read out.
     */
    countMetadata(query: HistoryScopeQuery & { roots: string[] }): { total: number; subagents: number } {
        const { clauses, params } = this.scopeWhere(query);
        const counted = this.db
            .query<{ total: number; subagents: number }, Array<string | number>>(`
                SELECT count(*) AS total, coalesce(sum(m.is_subagent = 1), 0) AS subagents FROM session_metadata m
                LEFT JOIN file_index f ON f.source_key = m.source_key
                WHERE ${clauses.join(" AND ")} AND f.root IN (SELECT value FROM json_each(?))
            `)
            .get(...params, SafeJSON.stringify(query.roots));

        return { total: counted?.total ?? 0, subagents: counted?.subagents ?? 0 };
    }

    /**
     * The scope facts of the scope query's rows. `outsideRoots` keeps the rows whose recorded root is none of them or
     * unknown, the ones `countMetadata` leaves out; `limit` reads that many rows, newest mtime first.
     */
    listScopeFacts(query: HistoryScopeQuery & { outsideRoots?: string[]; limit?: number }): HistoryScopeFacts[] {
        const { clauses, params } = this.scopeWhere(query);

        if (query.outsideRoots) {
            clauses.push("(f.root IS NULL OR f.root NOT IN (SELECT value FROM json_each(?)))");
            params.push(SafeJSON.stringify(query.outsideRoots));
        }

        const limit = query.limit === undefined ? "" : " ORDER BY m.mtime DESC LIMIT ?";
        if (query.limit !== undefined) {
            params.push(query.limit);
        }

        const rows = this.db
            .query<ScopeFactsRow, Array<string | number>>(`
                SELECT m.provider, m.source_key, m.file_path, f.root, m.session_id, m.native_id, m.is_subagent, m.cwd,
                    m.project, m.project_directory, m.mtime, m.first_timestamp, m.last_timestamp
                FROM session_metadata m
                LEFT JOIN file_index f ON f.source_key = m.source_key
                WHERE ${clauses.join(" AND ")}${limit}
            `)
            .all(...params);

        return rows.map((row) => ({
            providerId: row.provider,
            sourceKey: row.source_key,
            filePath: row.file_path,
            root: row.root,
            sessionId: row.session_id,
            nativeId: row.native_id,
            isSubagent: row.is_subagent === 1,
            cwd: row.cwd,
            project: row.project,
            projectDirectory: row.project_directory,
            mtime: row.mtime,
            firstTimestamp: row.first_timestamp,
            lastTimestamp: row.last_timestamp,
        }));
    }

    getMetadataBySourceKey(options: { providerId: string; sourceKey: string }): CachedHistoryMetadata | null {
        return (
            this.listMetadata({ providerId: options.providerId, sourceKeys: [options.sourceKey], limit: 1 })[0] ?? null
        );
    }

    getMetadataByFilePath(options: { providerId: string; filePath: string }): CachedHistoryMetadata | null {
        return this.listMetadata({ ...options, limit: 1 })[0] ?? null;
    }

    getMetadataBySessionId(options: { providerId: string; sessionId: string }): CachedHistoryMetadata | null {
        const exact = this.listMetadata({ ...options, limit: 1 })[0];
        if (exact) {
            return exact;
        }
        const suffix = `${sep}${options.sessionId}.jsonl`;
        const row = this.db
            .query<MetadataRow, [string, string]>(`
                SELECT m.*, f.root FROM session_metadata m
                LEFT JOIN file_index f ON f.source_key = m.source_key
                WHERE m.provider = ? AND m.file_path LIKE ? LIMIT 1
            `)
            .get(options.providerId, `%${suffix}`);
        return row ? decodeMetadata(row) : null;
    }

    getMetadataByDir(options: { providerId: string; dirPath: string }): CachedHistoryMetadata[] {
        const prefix = options.dirPath.endsWith(sep) ? options.dirPath : `${options.dirPath}${sep}`;
        return this.listMetadata({
            providerId: options.providerId,
            pathPrefix: prefix,
            orderBy: "firstTimestamp",
        });
    }

    getMetadataByProject(options: { providerId: string; project: string }): CachedHistoryMetadata[] {
        return this.listMetadata({
            providerId: options.providerId,
            project: options.project,
            orderBy: "firstTimestamp",
        });
    }

    upsertLegacyMetadata(options: { providerId: string; record: SessionMetadataRecord }): void {
        const existing = this.getMetadataByFilePath({
            providerId: options.providerId,
            filePath: options.record.filePath,
        });
        const sourceKey =
            existing?.sourceKey ??
            unresolvedHistorySourceKey({
                providerId: options.providerId,
                filePath: options.record.filePath,
            });
        this.db
            .query(`
                INSERT INTO session_metadata (
                    source_key, provider, file_path, session_id, custom_title, summary,
                    first_prompt, git_branch, project, cwd, mtime, first_timestamp,
                    is_subagent, all_user_text
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_key) DO UPDATE SET
                    file_path = excluded.file_path,
                    session_id = excluded.session_id,
                    custom_title = excluded.custom_title,
                    summary = excluded.summary,
                    first_prompt = excluded.first_prompt,
                    git_branch = excluded.git_branch,
                    project = excluded.project,
                    cwd = excluded.cwd,
                    mtime = excluded.mtime,
                    first_timestamp = excluded.first_timestamp,
                    is_subagent = excluded.is_subagent,
                    all_user_text = excluded.all_user_text
            `)
            .run(
                sourceKey,
                options.providerId,
                options.record.filePath,
                options.record.sessionId,
                options.record.customTitle,
                options.record.summary,
                options.record.firstPrompt,
                options.record.gitBranch,
                options.record.project,
                options.record.cwd,
                options.record.mtime,
                options.record.firstTimestamp,
                options.record.isSubagent ? 1 : 0,
                options.record.allUserText
            );
    }

    removeMetadata(options: { providerId: string; filePath: string }): void {
        this.removeMetadataBatch({ providerId: options.providerId, filePaths: [options.filePath] });
    }

    removeMetadataBatch(options: { providerId: string; filePaths: string[] }): void {
        if (options.filePaths.length === 0) {
            return;
        }
        const statement = this.db.prepare("DELETE FROM session_metadata WHERE provider = ? AND file_path = ?");
        const invalidate = this.db.prepare(
            "UPDATE file_index SET metadata_revision=NULL, metadata_parser_version=NULL WHERE provider=? AND file_path=?"
        );
        this.db
            .transaction((filePaths: string[]) => {
                for (const filePath of filePaths) {
                    statement.run(options.providerId, filePath);
                    invalidate.run(options.providerId, filePath);
                }
            })
            .immediate(options.filePaths);
    }

    clearMetadata(providerId: string): void {
        this.db
            .transaction(() => {
                this.db.query("DELETE FROM session_metadata WHERE provider = ?").run(providerId);
                this.db
                    .query(
                        "UPDATE file_index SET metadata_revision=NULL, metadata_parser_version=NULL WHERE provider=?"
                    )
                    .run(providerId);
            })
            .immediate();
    }

    /**
     * Rows the one-way migration carried over with a synthesized `source_key` and no source home.
     * Each ordinary search heals only the sources it refreshes, so after a migration the listing
     * is quietly short until enough searches have run — and nothing said so. Callers use this to
     * name the one command that finishes the job.
     */
    unresolvedIdentityCount(providerId: string): number {
        return this.db
            .query<{ n: number }, [string]>(
                "SELECT count(*) AS n FROM session_metadata WHERE provider = ? AND identity_status <> 'resolved'"
            )
            .get(providerId)!.n;
    }

    listMetadataFilePaths(providerId: string): string[] {
        return this.db
            .query<{ file_path: string }, [string]>(
                "SELECT file_path FROM session_metadata WHERE provider = ? ORDER BY file_path"
            )
            .all(providerId)
            .map((row) => row.file_path);
    }

    replaceMetadata(options: {
        metadata: HistoryMetadataRecord;
        revision: string;
        parserVersion: string;
        generation: number;
        expected: HistorySourceSnapshot | null;
    }): boolean {
        const { expected } = options;
        const metadata = boundHistoryMetadata(options.metadata);

        if (
            !metadata.providerId.trim() ||
            !metadata.nativeId.trim() ||
            !isAbsolute(metadata.sourceHome) ||
            metadata.sourceKey !== SafeJSON.stringify([metadata.providerId, metadata.sourceHome, metadata.nativeId])
        ) {
            throw new Error("Metadata source key does not match its provider/home/native identity");
        }

        return this.db
            .transaction(() => {
                const previous = this.getSource(expected?.sourceKey ?? metadata.sourceKey);

                if (
                    (expected === null && previous !== null) ||
                    (expected !== null &&
                        (previous === null ||
                            previous.providerId !== metadata.providerId ||
                            previous.filePath !== expected.filePath ||
                            previous.metadataRevision !== expected.metadataRevision ||
                            previous.generation !== expected.generation ||
                            previous.generation > options.generation))
                ) {
                    return false;
                }

                if (expected && expected.sourceKey !== metadata.sourceKey) {
                    if (this.getSource(metadata.sourceKey)) {
                        return false;
                    }

                    this.db
                        .query("UPDATE session_metadata SET source_key = ? WHERE source_key = ?")
                        .run(metadata.sourceKey, expected.sourceKey);
                    this.db
                        .query("UPDATE file_index SET source_key = ? WHERE source_key = ?")
                        .run(metadata.sourceKey, expected.sourceKey);
                    this.db
                        .query("UPDATE file_daily_stats SET source_key = ? WHERE provider = ? AND source_key = ?")
                        .run(metadata.sourceKey, metadata.providerId, expected.sourceKey);
                }

                this.db
                    .query(`
                INSERT INTO session_metadata (
                    source_key, provider, source_home, native_id, parent_native_id,
                    file_path, session_id, custom_title, summary, first_prompt, all_user_text,
                    git_branch, project, cwd, mtime, first_timestamp, last_timestamp,
                    project_directory, is_subagent, archived, resume_mode, identity_status, bounded_fields, storage_truncated_fields
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'resolved', ?, ?)
                ON CONFLICT(source_key) DO UPDATE SET
                    provider = excluded.provider, source_home = excluded.source_home,
                    native_id = excluded.native_id, parent_native_id = excluded.parent_native_id,
                    file_path = excluded.file_path, session_id = excluded.session_id,
                    custom_title = excluded.custom_title, summary = excluded.summary,
                    first_prompt = excluded.first_prompt, all_user_text = excluded.all_user_text,
                    git_branch = excluded.git_branch, project = excluded.project, cwd = excluded.cwd,
                    mtime = excluded.mtime, first_timestamp = excluded.first_timestamp,
                    last_timestamp = excluded.last_timestamp, project_directory = excluded.project_directory,
                    is_subagent = excluded.is_subagent, archived = excluded.archived,
                    resume_mode = excluded.resume_mode, identity_status = 'resolved', bounded_fields = excluded.bounded_fields,
                    storage_truncated_fields = excluded.storage_truncated_fields
            `)
                    .run(
                        metadata.sourceKey,
                        metadata.providerId,
                        metadata.sourceHome,
                        metadata.nativeId,
                        metadata.parentNativeId ?? null,
                        metadata.filePath,
                        metadata.sessionId,
                        metadata.customTitle,
                        metadata.summary,
                        metadata.firstPrompt,
                        metadata.allUserText,
                        metadata.gitBranch,
                        metadata.project,
                        metadata.cwd,
                        metadata.mtime,
                        metadata.firstTimestamp,
                        metadata.lastTimestamp ?? null,
                        metadata.projectDirectory ?? null,
                        metadata.isSubagent ? 1 : 0,
                        metadata.archived ? 1 : 0,
                        metadata.resumeMode,
                        SafeJSON.stringify(metadata.boundedFields),
                        SafeJSON.stringify(metadata.storageTruncatedFields ?? [])
                    );
                this.db
                    .query(`
                INSERT INTO file_index (source_key, provider, file_path, root, mtime, last_indexed,
                    metadata_revision, metadata_parser_version, generation)
                VALUES (?, ?, ?, ?, -1, '', ?, ?, ?)
                ON CONFLICT(source_key) DO UPDATE SET
                    file_path = excluded.file_path, root = excluded.root,
                    metadata_revision = excluded.metadata_revision,
                    metadata_parser_version = excluded.metadata_parser_version, generation = excluded.generation
            `)
                    .run(
                        metadata.sourceKey,
                        metadata.providerId,
                        metadata.filePath,
                        metadata.root,
                        options.revision,
                        options.parserVersion,
                        options.generation
                    );
                return true;
            })
            .immediate();
    }
}
