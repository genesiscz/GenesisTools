/**
 * Azure DevOps CLI Tool - Query Command
 *
 * Runs Azure DevOps queries and displays results with change detection.
 */

import { Api } from "@app/azure-devops/api";
import { CACHE_TTL, formatJSON, loadGlobalCache, saveGlobalCache, storage } from "@app/azure-devops/cache";
import { projectScopedKey, scopeConfigToProject } from "@app/azure-devops/lib/project-scope";
import {
    buildQueryTreeView,
    FALLBACK_QUERY_COLUMNS,
    formatQueryTreeMarkdown,
    formatQueryTreeText,
    relationsFromQueryResult,
    workItemIdsFromQueryResult,
} from "@app/azure-devops/lib/query-tree";
import { looksLikeWiql } from "@app/azure-devops/lib/wiql-input";
import type {
    AttachmentFilter,
    AzureConfig,
    ChangeInfo,
    OutputFormat,
    QueriesCache,
    QueryCache,
    QueryFilters,
    QueryItemMetadata,
    WorkItem,
} from "@app/azure-devops/types";
import {
    detectChanges,
    extractQueryId,
    findQueryByName,
    getRelativeTime,
    isQueryIdOrUrl,
    requireConfig,
} from "@app/azure-devops/utils";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { logger, out } from "@genesiscz/utils/logger";
import type { Command } from "commander";

// Silent mode for JSON output - suppresses progress messages
let silentMode = false;
const log = (msg: string): void => {
    if (!silentMode) {
        logger.info(msg);
    }
};

// ============= Output Formatters =============

function formatAI(queryId: string, items: WorkItem[], changes: ChangeInfo[], cacheTime?: Date): string {
    const lines: string[] = [];

    lines.push(`# Query Results: ${queryId}`);
    lines.push("");

    if (cacheTime) {
        lines.push(`Last checked: ${getRelativeTime(cacheTime)}`);
        lines.push("");
    }

    lines.push(`Total: ${items.length} work items`);
    lines.push("");

    // Work items table
    lines.push("| ID | Title | State | Severity | Changed | Assignee |");
    lines.push("|-----|-------|-------|----------|---------|----------|");
    for (const item of items) {
        const title = item.title.length > 40 ? `${item.title.slice(0, 37)}...` : item.title;
        const changed = item.changed ? formatLocalDateTimeStamp(item.changed, { seconds: false }) : "-";
        lines.push(
            `| ${item.id} | ${title} | ${item.state} | ${item.severity || "-"} | ${changed} | ${item.assignee || "-"} |`
        );
    }

    if (changes.length === 0) {
        lines.push("");
        lines.push("No changes detected since last check.");
    } else {
        lines.push("");
        lines.push(`## Changes Detected (${changes.length})`);

        for (const change of changes) {
            lines.push("");
            if (change.type === "new") {
                lines.push(`### NEW: #${change.id} - ${change.newData.title}`);
                lines.push(`- State: ${change.newData.state}`);
                lines.push(`- Severity: ${change.newData.severity || "N/A"}`);
                lines.push(`- Assignee: ${change.newData.assignee || "unassigned"}`);
            } else {
                lines.push(`### UPDATED: #${change.id} - ${change.newData.title}`);
                for (const c of change.changes) {
                    lines.push(`- ${c}`);
                }
            }
        }

        lines.push("");
        lines.push("## Action Required");
        lines.push("");
        lines.push("To get full details + comments for changed items, run:");
        for (const change of changes) {
            lines.push(`  ${toolCommand("azure-devops workitem")} ${change.id}`);
        }
    }

    return lines.join("\n");
}

function formatMD(items: WorkItem[]): string {
    const lines: string[] = [];
    lines.push("| ID | Title | State | Severity | Changed | Assignee |");
    lines.push("|---|---|---|---|---|---|");
    for (const item of items) {
        const changed = item.changed ? formatLocalDateTimeStamp(item.changed, { seconds: false }) : "-";
        lines.push(
            `| ${item.id} | ${item.title.slice(0, 50)} | ${item.state} | ${item.severity || "-"} | ${changed} | ${item.assignee || "-"} |`
        );
    }
    return lines.join("\n");
}

// ============= Query ID Resolution =============

/**
 * Resolve query input to a query ID
 * Supports: URL, GUID, or query name (with fuzzy matching)
 */
async function resolveQueryId(input: string, api: Api, config: AzureConfig): Promise<string> {
    // The guard sits here rather than at the call site because everything that reaches fuzzy name
    // matching comes through this function. Matching never refuses: it returns the best-scoring
    // saved query, so a WIQL string comes back as somebody else's rows and reads like an answer.
    if (looksLikeWiql(input)) {
        throw new Error(
            [
                "This input looks like a WIQL statement, and `query` does not run WIQL.",
                "`query` resolves a SAVED query by name, id or URL; passing WIQL would fuzzy-match it",
                "against query names and return an unrelated query's rows.",
                "",
                `  Search history server-side:  ${toolCommand("azure-devops history search")} --wiql --assigned-to <name>`,
                `  Where you were mentioned:    ${toolCommand("azure-devops history mentions")} --user "<name>" --from <date>`,
            ].join("\n")
        );
    }

    // If it looks like a GUID or URL, use extractQueryId
    if (isQueryIdOrUrl(input)) {
        return extractQueryId(input);
    }

    // Otherwise, treat as a query name - need to search
    log(`Searching for query: "${input}"`);

    // Load queries cache
    await storage.ensureDirs();
    let queriesCache = await storage.getCacheFile<QueriesCache>("queries-list.json", CACHE_TTL.queries);

    // Refresh cache if needed
    if (!queriesCache || queriesCache.project !== config.project) {
        log("Fetching queries list from Azure DevOps...");
        const queries = await api.getAllQueries();
        queriesCache = {
            project: config.project,
            queries,
            fetchedAt: new Date().toISOString(),
        };
        await storage.putCacheFile("queries-list.json", queriesCache, CACHE_TTL.queries);
        log(`Cached ${queries.length} queries`);
    }

    // Get IDs of recently-used queries from cache files for boosted fuzzy matching
    const cacheFiles = await storage.listCacheFiles(false);
    const recentQueryIds = new Set<string>(
        cacheFiles
            .filter((f) => f.startsWith("query-") && f.endsWith(".json"))
            .map((f) => f.replace(/^query-/, "").replace(/\.json$/, ""))
    );

    // Find the best match
    const result = findQueryByName(input, queriesCache.queries, recentQueryIds);

    if (!result) {
        throw new Error(`No query found matching "${input}". Use --query with a GUID or URL instead.`);
    }

    // If exact match (score = 1.0), use it directly
    if (result.score >= 0.95) {
        log(`Found query: "${result.query.name}" (${result.query.path})`);
        return result.query.id;
    }

    // If good match but not exact, show what we found
    log(`Best match: "${result.query.name}" (${result.query.path}) [${Math.round(result.score * 100)}% match]`);

    if (result.alternatives.length > 0) {
        log(`   Other matches:`);
        for (const alt of result.alternatives) {
            log(`   - "${alt.name}" (${alt.path})`);
        }
    }

    return result.query.id;
}

// ============= Work Item Download Handler (to be set externally) =============

/**
 * Function to handle work item downloads.
 * This is set by the workitem command module to allow downloading work items.
 */
export type WorkItemHandler = (
    input: string,
    format: OutputFormat,
    forceRefresh: boolean,
    category?: string,
    taskFolders?: boolean,
    queryMetadata?: Map<number, QueryItemMetadata>,
    fetchOptions?: { comments?: boolean; updates?: boolean },
    attachmentFilter?: AttachmentFilter,
    downloadImages?: boolean,
    full?: boolean,
    /** The config the query ran with, so the items download from the query's project; default: the configured one. */
    config?: AzureConfig
) => Promise<void>;

let workItemHandler: WorkItemHandler | null = null;

/**
 * Set the work item handler function.
 * Called by workitem.ts to enable work item downloads from queries.
 */
export function setWorkItemHandler(handler: WorkItemHandler): void {
    workItemHandler = handler;
}

// ============= Main Query Handler =============

interface QueryOptions {
    format: OutputFormat;
    force: boolean;
    state?: string;
    severity?: string;
    changesFrom?: string;
    changesTo?: string;
    downloadWorkitems?: boolean;
    category?: string;
    taskFolders?: boolean;
    images?: boolean;
    tree?: boolean;
    project?: string;
}

/**
 * Print a saved query the way the query editor does: parent/child indent and the query's own columns.
 * State and severity filters stay on the flat path. Applying them here would hide a parent whose
 * child is the row you still need, or the reverse.
 */
async function handleQueryTree(
    config: AzureConfig,
    input: string,
    format: OutputFormat,
    downloadWorkitems: boolean | undefined,
    category: string | undefined,
    taskFolders: boolean | undefined,
    downloadImages: boolean | undefined,
    filters: QueryFilters | undefined
): Promise<void> {
    if (filters?.states?.length || filters?.severities?.length || filters?.changesFrom || filters?.changesTo) {
        logger.warn("[query] --tree prints the whole saved query; --state, --severity and --changes-* are not applied");
    }

    const api = new Api(config);
    const queryId = await resolveQueryId(input, api, config);
    const saved = await api.getSavedQuery(queryId);
    const result = await api.getQueryResult(queryId);
    const relations = relationsFromQueryResult(result);
    const ids = workItemIdsFromQueryResult(result);
    const columns = saved.columns.length > 0 ? saved.columns : FALLBACK_QUERY_COLUMNS;
    const referenceNames = [...new Set(columns.map((column) => column.referenceName))];
    const fieldsById =
        ids.length === 0
            ? new Map<number, Record<string, unknown>>()
            : await api.getWorkItemFields(ids, referenceNames, { asOf: result.asOf ?? undefined });
    const view = buildQueryTreeView({
        id: saved.id,
        name: saved.name,
        path: saved.path,
        queryType: result.queryType ?? saved.queryType,
        wiql: saved.wiql,
        asOf: result.asOf ?? null,
        columns,
        relations,
        fieldsById,
        urlFor: (id) => api.generateWorkItemUrl(id),
    });

    switch (format) {
        case "json":
            out.println(formatJSON(view));
            break;
        case "md":
            out.println(formatQueryTreeMarkdown(view));
            break;
        case "ai":
            out.println(formatQueryTreeText(view));
            break;
    }

    if (!downloadWorkitems || ids.length === 0) {
        return;
    }

    if (!workItemHandler) {
        throw new Error("Work item handler not available. Cannot download work items.");
    }

    log(`\nDownloading ${ids.length} work items${category ? ` to category: ${category}` : ""}...\n`);
    await workItemHandler(
        ids.join(","),
        format,
        false,
        category,
        taskFolders ?? false,
        undefined,
        { comments: true },
        undefined,
        downloadImages,
        undefined,
        config
    );
}

/**
 * Handle query command - run query and display results
 */
export async function handleQuery(
    input: string,
    format: OutputFormat,
    forceRefresh: boolean,
    filters?: QueryFilters,
    downloadWorkitems?: boolean,
    category?: string,
    taskFolders?: boolean,
    downloadImages?: boolean,
    tree = false,
    project?: string
): Promise<void> {
    silentMode = format === "json"; // Suppress progress messages for JSON output
    // A saved query of another project is reachable through any project route, but its @project
    // macro then means the route's project, so the query runs where its URL (or --project) says.
    const configured = requireConfig();
    const config = scopeConfigToProject(configured, { input, project });

    if (tree) {
        await handleQueryTree(config, input, format, downloadWorkitems, category, taskFolders, downloadImages, filters);
        return;
    }

    logger.debug(`[query] Starting with input: ${input}, force=${forceRefresh}`);
    if (filters) {
        logger.debug(
            `[query] Filters: states=${filters.states?.join(",")}, severities=${filters.severities?.join(",")}`
        );
    }

    logger.debug(`[query] Config loaded: org=${config.org}, project=${config.project}`);
    const api = new Api(config);
    logger.debug(`[query] Resolving query ID from input...`);
    const queryId = await resolveQueryId(input, api, config);
    logger.debug(`[query] Resolved query ID: ${queryId}`);

    // Load old cache
    logger.debug(`[query] Loading cache (force=${forceRefresh})...`);
    // A saved query's @project means the project it runs in, so each project keeps its own baseline and defaults.
    const cacheKey = projectScopedKey(queryId, config, configured);
    const rawCache = forceRefresh ? null : await loadGlobalCache<QueryCache>("query", cacheKey);
    const oldCache = rawCache?.items || null;
    const oldCacheTime = rawCache?.fetchedAt ? new Date(rawCache.fetchedAt) : undefined;
    logger.debug(
        `[query] Cache: ${rawCache ? `found with ${oldCache?.length || 0} items` : "not found or forced refresh"}`
    );

    // Run query
    logger.debug(`[query] Running query via API...`);
    let items = await api.runQuery(queryId);
    logger.debug(`[query] Query returned ${items.length} items`);

    // Apply filters
    if (filters?.states && filters.states.length > 0) {
        const normalizedStates = filters.states.map((s) => s.toLowerCase());
        const beforeCount = items.length;
        items = items.filter((item) => normalizedStates.includes(item.state.toLowerCase()));
        logger.debug(`[query] State filter: ${beforeCount} → ${items.length} items`);
    }
    if (filters?.severities && filters.severities.length > 0) {
        const normalizedSeverities = filters.severities.map((s) => s.toLowerCase());
        const beforeCount = items.length;
        items = items.filter((item) => item.severity && normalizedSeverities.includes(item.severity.toLowerCase()));
        logger.debug(`[query] Severity filter: ${beforeCount} → ${items.length} items`);
    }

    // Detect changes
    logger.debug(`[query] Detecting changes...`);
    let changes = oldCache
        ? detectChanges(oldCache, items)
        : items.map((item) => ({
              type: "new" as const,
              id: item.id,
              changes: ["Initial load"],
              newData: {
                  id: item.id,
                  changed: item.changed,
                  rev: item.rev,
                  title: item.title,
                  state: item.state,
                  severity: item.severity,
                  assignee: item.assignee,
                  url: item.url,
              },
          }));

    // Filter changes by date range if specified
    if (filters?.changesFrom || filters?.changesTo) {
        changes = changes.filter((change) => {
            const changeDate = new Date(change.newData.changed);
            if (filters.changesFrom && changeDate < filters.changesFrom) {
                return false;
            }
            if (filters.changesTo && changeDate > filters.changesTo) {
                return false;
            }
            return true;
        });
    }

    // Save to global cache (including query-level category/taskFolders if provided)
    const cacheData: QueryCache = {
        items: items.map((item) => ({
            id: item.id,
            changed: item.changed,
            rev: item.rev,
            title: item.title,
            state: item.state,
            severity: item.severity,
            assignee: item.assignee,
            createdAt: item.created,
            createdBy: item.createdBy,
            changedBy: item.changedBy,
            url: item.url,
        })),
        fetchedAt: new Date().toISOString(),
        // Store query-level settings for work item downloads
        category: category ?? rawCache?.category,
        taskFolders: taskFolders ?? rawCache?.taskFolders,
    };
    await saveGlobalCache("query", cacheKey, cacheData);

    // Output
    switch (format) {
        case "ai":
            out.println(formatAI(queryId, items, oldCache ? changes : [], oldCacheTime));
            break;
        case "md":
            out.println(formatMD(items));
            break;
        case "json":
            out.println(formatJSON({ items, changes: oldCache ? changes : [] }));
            break;
    }

    // Download all work items if requested
    if (downloadWorkitems && items.length > 0) {
        if (!workItemHandler) {
            throw new Error("Work item handler not available. Cannot download work items.");
        }

        // Use cached query settings as defaults if not explicitly provided
        const effectiveCategory = cacheData.category;
        const effectiveTaskFolders = cacheData.taskFolders ?? false;

        // Build metadata map from fresh query results for smart cache comparison
        const queryMetadata = new Map<number, QueryItemMetadata>(
            items.map((item) => [item.id, { id: item.id, changed: item.changed, rev: item.rev }])
        );

        log(
            `\nDownloading ${items.length} work items${effectiveCategory ? ` to category: ${effectiveCategory}` : ""}${effectiveTaskFolders ? " (with task folders)" : ""}...\n`
        );
        const ids = items.map((item) => item.id).join(",");
        // Pass queryMetadata for smart comparison (ignores forceRefresh when metadata available)
        await workItemHandler(
            ids,
            format,
            false,
            effectiveCategory,
            effectiveTaskFolders,
            queryMetadata,
            {
                comments: true,
            },
            undefined,
            downloadImages,
            undefined,
            config
        );
    }
}

// ============= Command Registration =============

/**
 * Register the query command on the program
 */
export function registerQueryCommand(program: Command): void {
    program
        .command("query <input>")
        .description("Run an Azure DevOps query and display results")
        .option("-f, --format <format>", "Output format (ai, md, json)", "ai")
        .option("--force", "Force refresh, ignore cache")
        .option("--state <states>", "Filter by state (comma-separated)")
        .option("--severity <sev>", "Filter by severity (comma-separated)")
        .option("--changes-from <date>", "Show changes from this date")
        .option("--changes-to <date>", "Show changes up to this date")
        .option("--download-workitems", "Download all work items to tasks/")
        .option("--category <name>", "Save to tasks/<category>/")
        .option("--task-folders", "Save in tasks/<id>/ subfolder")
        .option("--images", "Download inline images from description and comments")
        .option("--tree", "Print the saved query as a tree, including every column the query shows")
        .option(
            "--project <name>",
            "Project of the query (default: the project in the URL, else the configured project)"
        )
        .action(async (input: string, options: QueryOptions) => {
            // Parse filters from options
            const filters: QueryFilters = {};

            if (options.state) {
                filters.states = options.state
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean);
            }
            if (options.severity) {
                filters.severities = options.severity
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean);
            }
            if (options.changesFrom) {
                const d = new Date(options.changesFrom);
                if (!Number.isNaN(d.getTime())) {
                    filters.changesFrom = d;
                }
            }
            if (options.changesTo) {
                const d = new Date(options.changesTo);
                if (!Number.isNaN(d.getTime())) {
                    filters.changesTo = d;
                }
            }

            await handleQuery(
                input,
                options.format,
                options.force ?? false,
                filters,
                options.downloadWorkitems,
                options.category,
                options.taskFolders,
                options.images,
                options.tree ?? false,
                options.project
            );
        });
}
