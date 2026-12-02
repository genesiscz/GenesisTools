#!/usr/bin/env node

import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { serveStdio } from "@genesiscz/utils/mcp/stdio";
import {
    type CallToolResult,
    type ListToolsResult,
    ProtocolError,
    ProtocolErrorCode,
    Server,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import axios, { type AxiosInstance } from "axios";
import { stopJenkinsBuild } from "../rest/stop";
import { triggerJenkinsBuild } from "../rest/trigger";
import { createClient } from "./client";
import { JenkinsAuthMissingError, resolveAuth } from "./credentials";
import { axiosLogFields, extractErrors } from "./errors";
import { formatDuration, formatStageLine, statusBody } from "./format";
import { fetchLog, grepLog } from "./log";
import { type BuildMeta, findFailingLeaf, flattenBuildMeta, getStages } from "./pipeline";
import { resolveRef } from "./url";

const JOB_PATH_DESC =
    'Jenkins job path (e.g. "job/X/job/Y") or full Jenkins URL — build number and selected-node are auto-extracted from the URL.';

interface GetBuildStatusArgs {
    jobPath: string;
    buildNumber?: string;
}

interface TriggerBuildArgs {
    jobPath: string;
    parameters?: Record<string, unknown>;
}

interface GetBuildLogArgs {
    jobPath: string;
    buildNumber?: string;
    nodeId?: string;
    grep?: string;
}

interface ListJobsArgs {
    folderPath?: string;
    limit?: number;
}

interface GetBuildHistoryArgs {
    jobPath: string;
    limit?: number;
    /** When true (default), include displayName, causes, parameters, branch, SCM revision, estimatedDuration. */
    expand?: boolean;
}

interface StopBuildArgs {
    jobPath: string;
    buildNumber: string;
}

interface GetQueueArgs {
    limit?: number;
}

interface GetJobConfigArgs {
    jobPath: string;
}

interface BuildRefArgs {
    jobPath: string;
    buildNumber?: string;
}

interface GetPipelineStagesArgs extends BuildRefArgs {
    expand?: boolean;
}

type ArgFieldType = "string" | "number" | "boolean" | "object";

interface ArgSchema {
    required?: Record<string, ArgFieldType>;
    optional?: Record<string, ArgFieldType>;
}

function buildRef(raw: unknown, toolName: string): BuildRefArgs {
    return parseArgs<BuildRefArgs>(
        raw,
        { required: { jobPath: "string" }, optional: { buildNumber: "string" } },
        toolName
    );
}

function parseArgs<T>(raw: unknown, schema: ArgSchema, toolName: string): T {
    if (raw === null || typeof raw !== "object") {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `${toolName}: arguments must be an object`);
    }

    const args = raw as Record<string, unknown>;

    for (const [field, type] of Object.entries(schema.required ?? {})) {
        const value = args[field];

        if (type === "string" && (typeof value !== "string" || value === "")) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `${toolName}: '${field}' must be a non-empty string`
            );
        }

        if (type !== "string" && typeof value !== type) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, `${toolName}: '${field}' must be a ${type}`);
        }
    }

    for (const [field, type] of Object.entries(schema.optional ?? {})) {
        const value = args[field];

        if (value === undefined || value === null) {
            continue;
        }

        if (typeof value !== type) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, `${toolName}: '${field}' must be a ${type}`);
        }
    }

    return args as T;
}

class JenkinsServer {
    protected server: Server;
    // Resolved on the first tool call, never in the constructor: a server that
    // exits at startup shows an MCP client "failed to connect" and hides the one
    // sentence that fixes it. Starting lets tools/list work and puts the setup
    // instructions in the tool error instead.
    protected client!: AxiosInstance;
    protected baseUrl!: string;
    private authReady: Promise<void> | null = null;
    private authDone = false;

    protected getMcpServer(): Server {
        return this.server;
    }

    protected async ensureAuth(): Promise<void> {
        if (this.authDone) {
            return;
        }

        this.authReady ??= (async () => {
            const auth = await resolveAuth();
            this.client = createClient(auth);
            this.baseUrl = auth.url;
            this.authDone = true;
        })();

        try {
            await this.authReady;
        } catch (error) {
            // Drop the rejected promise so a `tools jenkins login` in another
            // terminal takes effect on the next call instead of this session
            // caching the failure forever.
            this.authReady = null;
            throw error;
        }
    }

    constructor() {
        this.server = new Server({ name: "jenkins-server", version: "0.2.0" }, { capabilities: { tools: {} } });

        this.setupToolHandlers();

        this.server.onerror = (error: Error) => logger.error({ err: error }, "[MCP Error]");
        process.on("SIGINT", async () => {
            logger.info("Jenkins MCP server shutting down (SIGINT)");
            await this.server.close();
            process.exit(0);
        });
    }

    private setupToolHandlers() {
        this.server.setRequestHandler(
            "tools/list",
            async (): Promise<ListToolsResult> => ({
                tools: [
                    {
                        name: "get_build_status",
                        description: "Get the status of a Jenkins build",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                                buildNumber: { type: "string", description: 'Build number (or "lastBuild")' },
                            },
                            required: ["jobPath"],
                        },
                    },
                    {
                        name: "trigger_build",
                        description:
                            "Trigger a new Jenkins build. A parameterized job without `parameters` starts with its default values. Fails when Jenkins does not queue the build. Returns the queue URL, and the build number once the build leaves the queue.",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                                parameters: {
                                    type: "object" as const,
                                    description: "Build parameters (optional)",
                                    additionalProperties: true,
                                },
                            },
                            required: ["jobPath"],
                        },
                    },
                    {
                        name: "get_build_log",
                        description:
                            "Fetch a build's console log (or a single node's log when nodeId is set), strip HTML timestamp wrappers, and save to $TMPDIR/jenkins-mcp/. Returns the file path + summary. If `grep` is set, also returns matching lines formatted as 'L<lineno>: <text>' (caps at 200 matches). Token-efficient: bytes never enter the response unless you grep.",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                                buildNumber: { type: "string", description: 'Build number (or "lastBuild")' },
                                nodeId: {
                                    type: "string",
                                    description: "Pipeline node id (selected-node) — fetch just this node's log",
                                },
                                grep: {
                                    type: "string",
                                    description:
                                        "Regex to filter lines. Returns up to 200 matches as 'L<n>: <text>' strings.",
                                },
                            },
                            required: ["jobPath"],
                        },
                    },
                    {
                        name: "list_jobs",
                        description: "List Jenkins jobs in a folder or at root",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                folderPath: {
                                    type: "string",
                                    description: 'Folder path (e.g. "job/Foo"); empty for root',
                                },
                                limit: { type: "number", description: "Max jobs to return" },
                            },
                            required: [],
                        },
                    },
                    {
                        name: "get_build_history",
                        description:
                            "Get build history for a Jenkins job. With expand=true (default), each entry also has displayName, causes (who/what triggered), parameters, branch, SCM revision, and estimatedDuration.",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                                limit: { type: "number", description: "Number of recent builds (default 10)" },
                                expand: {
                                    type: "boolean",
                                    description:
                                        "Include richer per-build fields (default true). Pass false for a minimal status-only listing.",
                                },
                            },
                            required: ["jobPath"],
                        },
                    },
                    {
                        name: "stop_build",
                        description:
                            "Stop a running Jenkins build. Fails when Jenkins refuses. Returns state (stopped, stopping, unconfirmed or notRunning), the build result and the HTTP status of the stop request. A build that has finished gets no stop request.",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                                buildNumber: { type: "string", description: 'Build number (or "lastBuild")' },
                            },
                            required: ["jobPath", "buildNumber"],
                        },
                    },
                    {
                        name: "get_queue",
                        description: "Get the current Jenkins build queue",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                limit: { type: "number", description: "Max queue items to return" },
                            },
                            required: [],
                        },
                    },
                    {
                        name: "get_job_config",
                        description: "Get the configuration of a Jenkins job",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                            },
                            required: ["jobPath"],
                        },
                    },
                    {
                        name: "get_pipeline_stages",
                        description:
                            "Get the pipeline stage tree for a build (wfapi/describe). With expand=true, includes parallel branch flow nodes. Answers 'what is ?selected-node=N?'.",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                                buildNumber: { type: "string", description: "Build number" },
                                expand: {
                                    type: "boolean",
                                    description: "Include stageFlowNodes (parallel branches inside each stage)",
                                },
                            },
                            required: ["jobPath"],
                        },
                    },
                    {
                        name: "get_failing_node",
                        description:
                            "Find the failing stage (and innermost failing flow node) for a build, fetch its log, and return regex-extracted error windows. One-shot 'what failed and why'.",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                                buildNumber: { type: "string", description: "Build number" },
                            },
                            required: ["jobPath"],
                        },
                    },
                    {
                        name: "get_build_info",
                        description:
                            "Extended build info: parameters, causes (who/what triggered), builtOn (agent), executor, estimated duration.",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                                buildNumber: { type: "string", description: "Build number" },
                            },
                            required: ["jobPath"],
                        },
                    },
                    {
                        name: "get_build_changes",
                        description: "SCM changeSet (commits, authors) + build trigger causes for a build.",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                                buildNumber: { type: "string", description: "Build number" },
                            },
                            required: ["jobPath"],
                        },
                    },
                    {
                        name: "wait_for_build",
                        description:
                            "Snapshot current build state with full stage list + durations, then suggest the CLI 'monitor' command to background via Bash for live stage lines and click-to-Brave notifications. Does NOT poll itself.",
                        inputSchema: {
                            type: "object" as const,
                            properties: {
                                jobPath: { type: "string", description: JOB_PATH_DESC },
                                buildNumber: { type: "string", description: "Build number" },
                            },
                            required: ["jobPath"],
                        },
                    },
                ],
            })
        );

        this.server.setRequestHandler("tools/call", async (request): Promise<CallToolResult> => {
            try {
                const raw = request.params.arguments ?? {};
                const name = request.params.name;

                await this.ensureAuth();

                switch (name) {
                    case "get_build_status":
                        return await this.getBuildStatus(
                            parseArgs<GetBuildStatusArgs>(
                                raw,
                                { required: { jobPath: "string" }, optional: { buildNumber: "string" } },
                                name
                            )
                        );
                    case "trigger_build":
                        return await this.triggerBuild(
                            parseArgs<TriggerBuildArgs>(
                                raw,
                                { required: { jobPath: "string" }, optional: { parameters: "object" } },
                                name
                            )
                        );
                    case "get_build_log":
                        return await this.getBuildLog(
                            parseArgs<GetBuildLogArgs>(
                                raw,
                                {
                                    required: { jobPath: "string" },
                                    optional: { buildNumber: "string", nodeId: "string", grep: "string" },
                                },
                                name
                            )
                        );
                    case "list_jobs":
                        return await this.listJobs(
                            parseArgs<ListJobsArgs>(raw, { optional: { folderPath: "string", limit: "number" } }, name)
                        );
                    case "get_build_history":
                        return await this.getBuildHistory(
                            parseArgs<GetBuildHistoryArgs>(
                                raw,
                                {
                                    required: { jobPath: "string" },
                                    optional: { limit: "number", expand: "boolean" },
                                },
                                name
                            )
                        );
                    case "stop_build":
                        return await this.stopBuild(
                            parseArgs<StopBuildArgs>(
                                raw,
                                { required: { jobPath: "string", buildNumber: "string" } },
                                name
                            )
                        );
                    case "get_queue":
                        return await this.getQueue(
                            parseArgs<GetQueueArgs>(raw, { optional: { limit: "number" } }, name)
                        );
                    case "get_job_config":
                        return await this.getJobConfig(
                            parseArgs<GetJobConfigArgs>(raw, { required: { jobPath: "string" } }, name)
                        );
                    case "get_pipeline_stages":
                        return await this.getPipelineStages(
                            parseArgs<GetPipelineStagesArgs>(
                                raw,
                                {
                                    required: { jobPath: "string" },
                                    optional: { buildNumber: "string", expand: "boolean" },
                                },
                                name
                            )
                        );
                    case "get_failing_node":
                        return await this.getFailingNode(buildRef(raw, name));
                    case "get_build_info":
                        return await this.getBuildInfo(buildRef(raw, name));
                    case "get_build_changes":
                        return await this.getBuildChanges(buildRef(raw, name));
                    case "wait_for_build":
                        return await this.waitForBuild(buildRef(raw, name));
                    default:
                        throw new ProtocolError(ProtocolErrorCode.MethodNotFound, `Unknown tool: ${name}`);
                }
            } catch (error) {
                if (error instanceof ProtocolError) {
                    throw error;
                }

                // InvalidRequest, not InternalError: nothing went wrong inside the
                // server, the caller has no credentials yet. The message names the
                // command that fixes it, which is the whole point of not throwing
                // at startup.
                if (error instanceof JenkinsAuthMissingError) {
                    throw new ProtocolError(ProtocolErrorCode.InvalidRequest, error.message);
                }

                if (axios.isAxiosError(error)) {
                    logger.warn({ ...axiosLogFields(error), tool: request.params.name }, "Jenkins API call failed");
                    throw new ProtocolError(
                        ProtocolErrorCode.InternalError,
                        `Jenkins API error: ${error.response?.data?.message || error.message}`
                    );
                }

                logger.error({ error, tool: request.params.name }, "Jenkins MCP tool call failed");
                throw new ProtocolError(
                    ProtocolErrorCode.InternalError,
                    error instanceof Error ? error.message : "Unknown error"
                );
            }
        });
    }

    private text(value: unknown) {
        return {
            content: [
                {
                    type: "text" as const,
                    text: typeof value === "string" ? value : SafeJSON.stringify(value, null, 2),
                },
            ],
        };
    }

    private async getBuildStatus(args: GetBuildStatusArgs) {
        const ref = resolveRef({ input: args.jobPath, buildOverride: args.buildNumber });
        const build = ref.buildNumber ?? "lastBuild";
        const res = await this.client.get(`/${ref.jobPath}/${build}/api/json`);

        if (res.status !== 200) {
            throw new Error(`Build status returned ${res.status}`);
        }

        return this.text({
            building: res.data.building,
            result: res.data.result,
            timestamp: res.data.timestamp,
            duration: res.data.duration,
            url: res.data.url,
        });
    }

    private async triggerBuild(args: TriggerBuildArgs) {
        const ref = resolveRef({ input: args.jobPath });

        return this.text(
            await triggerJenkinsBuild(this.client, {
                jobPath: ref.jobPath,
                parameters: args.parameters,
                baseUrl: this.baseUrl,
            })
        );
    }

    private async getBuildLog(args: GetBuildLogArgs) {
        const ref = resolveRef({ input: args.jobPath, buildOverride: args.buildNumber, nodeOverride: args.nodeId });
        const build = ref.buildNumber ?? "lastBuild";
        const result = await fetchLog(this.client, ref.jobPath, build, { nodeId: ref.nodeId });

        const base = {
            path: result.path,
            sizeBytes: result.sizeBytes,
            lineCount: result.lineCount,
            nodeStatus: result.nodeStatus,
            truncated: result.truncated,
        };

        if (args.grep) {
            return this.text({ ...base, matches: grepLog(result.content, args.grep) });
        }

        return this.text(base);
    }

    private async listJobs(args: ListJobsArgs) {
        const folderPath = args.folderPath?.replace(/^\/+/, "").replace(/\/+$/, "") ?? "";
        const apiPath = folderPath ? `/${folderPath}/api/json` : "/api/json";
        const res = await this.client.get(apiPath);
        const all = (res.data.jobs ?? []) as Array<{
            name: string;
            url: string;
            color: string;
            buildable: boolean;
            lastBuild?: { number: number; url: string };
        }>;
        const limited = args.limit !== undefined ? all.slice(0, args.limit) : all;
        const jobs = limited.map((job) => ({
            name: job.name,
            url: job.url,
            color: job.color,
            buildable: job.buildable,
            lastBuildNumber: job.lastBuild?.number,
            lastBuildUrl: job.lastBuild?.url,
        }));
        return this.text({
            folderPath: folderPath || "root",
            totalJobs: all.length,
            returned: jobs.length,
            jobs,
        });
    }

    private async getBuildHistory(args: GetBuildHistoryArgs) {
        const ref = resolveRef({ input: args.jobPath });
        const limit = args.limit ?? 10;
        const expand = args.expand ?? true;
        const baseFields = "number,result,timestamp,duration,building,url";
        const expandedFields = expand
            ? `,displayName,estimatedDuration,actions[causes[shortDescription,upstreamProject,upstreamBuild],parameters[name,value],lastBuiltRevision[branch[name,SHA1]],remoteUrls]`
            : "";
        const treeQuery = `builds[${baseFields}${expandedFields}]{0,${limit}}`;
        const res = await this.client.get(`/${ref.jobPath}/api/json?tree=${treeQuery}`);
        const builds = (res.data.builds ?? []) as Array<{
            number: number;
            result: string | null;
            timestamp: number;
            duration: number;
            building: boolean;
            url: string;
            displayName?: string;
            estimatedDuration?: number;
            actions?: unknown[];
        }>;
        const buildHistory = builds.map((b) => {
            const base = {
                number: b.number,
                result: b.result,
                timestamp: b.timestamp,
                duration: b.duration,
                building: b.building,
                url: b.url,
                date: new Date(b.timestamp).toISOString(),
            };

            if (!expand) {
                return base;
            }

            const meta = flattenBuildMeta(b.actions);
            return {
                ...base,
                displayName: b.displayName,
                estimatedDuration: b.estimatedDuration,
                ...meta,
            };
        });
        return this.text({ jobPath: ref.jobPath, totalBuilds: buildHistory.length, builds: buildHistory });
    }

    private async stopBuild(args: StopBuildArgs) {
        const ref = resolveRef({ input: args.jobPath, buildOverride: args.buildNumber });

        if (!ref.buildNumber) {
            throw new Error("buildNumber required");
        }

        return this.text(await stopJenkinsBuild(this.client, { jobPath: ref.jobPath, buildNumber: ref.buildNumber }));
    }

    private async getQueue(args: GetQueueArgs) {
        const res = await this.client.get("/queue/api/json");
        const all = (res.data.items ?? []) as Array<{
            id: number;
            task: { name: string; url: string };
            why: string;
            inQueueSince: number;
            stuck: boolean;
        }>;
        const limited = args.limit !== undefined ? all.slice(0, args.limit) : all;
        const queue = limited.map((item) => ({
            id: item.id,
            taskName: item.task.name,
            taskUrl: item.task.url,
            reason: item.why,
            inQueueSince: item.inQueueSince,
            inQueueSinceDate: new Date(item.inQueueSince).toISOString(),
            stuck: item.stuck,
        }));
        return this.text({ totalQueueItems: all.length, returned: queue.length, queue });
    }

    private async getJobConfig(args: GetJobConfigArgs) {
        const ref = resolveRef({ input: args.jobPath });
        const res = await this.client.get(`/${ref.jobPath}/api/json`);
        const info = res.data;
        return this.text({
            name: info.name,
            url: info.url,
            description: info.description,
            buildable: info.buildable,
            color: info.color,
            inQueue: info.inQueue,
            keepDependencies: info.keepDependencies,
            nextBuildNumber: info.nextBuildNumber,
            property: info.property,
            scm: info.scm,
            triggers: info.triggers,
            upstreamProjects: info.upstreamProjects,
            downstreamProjects: info.downstreamProjects,
            lastBuild: info.lastBuild,
            lastCompletedBuild: info.lastCompletedBuild,
            lastFailedBuild: info.lastFailedBuild,
            lastStableBuild: info.lastStableBuild,
            lastSuccessfulBuild: info.lastSuccessfulBuild,
            lastUnstableBuild: info.lastUnstableBuild,
            lastUnsuccessfulBuild: info.lastUnsuccessfulBuild,
        });
    }

    private async getPipelineStages(args: GetPipelineStagesArgs) {
        const ref = resolveRef({ input: args.jobPath, buildOverride: args.buildNumber });

        if (!ref.buildNumber) {
            throw new Error("buildNumber required (pass as arg or include in URL)");
        }

        const snap = await getStages(this.client, ref.jobPath, ref.buildNumber, { expand: args.expand });
        return this.text(snap);
    }

    private async getFailingNode(args: BuildRefArgs) {
        const ref = resolveRef({ input: args.jobPath, buildOverride: args.buildNumber });

        if (!ref.buildNumber) {
            throw new Error("buildNumber required");
        }

        const snap = await getStages(this.client, ref.jobPath, ref.buildNumber, { expand: true });
        const failing = findFailingLeaf(snap);

        if (!failing) {
            return this.text({
                stage: null,
                message:
                    snap.status === "SUCCESS"
                        ? "Build succeeded — no failing node"
                        : `Build status: ${snap.status} — no FAILED stage found`,
            });
        }

        const nodeId = failing.node?.id ?? failing.stage.id;
        const log = await fetchLog(this.client, ref.jobPath, ref.buildNumber, { nodeId });
        const errors = extractErrors(log.content);

        return this.text({
            stage: { id: failing.stage.id, name: failing.stage.name, status: failing.stage.status },
            failingNode: failing.node
                ? { id: failing.node.id, name: failing.node.name, status: failing.node.status }
                : null,
            logPath: log.path,
            sizeBytes: log.sizeBytes,
            lineCount: log.lineCount,
            errors,
        });
    }

    private async getBuildInfo(args: BuildRefArgs) {
        const ref = resolveRef({ input: args.jobPath, buildOverride: args.buildNumber });
        const build = ref.buildNumber ?? "lastBuild";
        const tree =
            "number,result,building,duration,timestamp,builtOn,displayName,estimatedDuration,executor[*],actions[parameters[name,value],causes[shortDescription,userId,upstreamProject,upstreamBuild],lastBuiltRevision[branch[name,SHA1]],remoteUrls]";
        const res = await this.client.get(`/${ref.jobPath}/${build}/api/json?tree=${tree}`);
        const data = res.data as {
            number: number;
            result: string | null;
            building: boolean;
            duration: number;
            timestamp: number;
            builtOn?: string;
            displayName?: string;
            estimatedDuration?: number;
            executor?: unknown;
            actions?: unknown[];
        };
        const meta: BuildMeta = flattenBuildMeta(data.actions);
        return this.text({
            number: data.number,
            result: data.result,
            building: data.building,
            duration: data.duration,
            timestamp: data.timestamp,
            date: new Date(data.timestamp).toISOString(),
            builtOn: data.builtOn,
            displayName: data.displayName,
            estimatedDuration: data.estimatedDuration,
            executor: data.executor,
            ...meta,
        });
    }

    private async getBuildChanges(args: BuildRefArgs) {
        const ref = resolveRef({ input: args.jobPath, buildOverride: args.buildNumber });
        const build = ref.buildNumber ?? "lastBuild";
        const tree =
            "changeSet[items[commitId,author[fullName],msg,timestamp,affectedPaths]],actions[causes[shortDescription,userId,upstreamProject,upstreamBuild]]";
        const res = await this.client.get(`/${ref.jobPath}/${build}/api/json?tree=${tree}`);
        const changeCount = res.data.changeSet?.items?.length ?? 0;
        const causes =
            (res.data.actions ?? []).flatMap((a: { causes?: unknown[] }) => a.causes ?? []).filter(Boolean) ?? [];
        return this.text({
            jobPath: ref.jobPath,
            buildNumber: build,
            changeCount,
            changes: res.data.changeSet?.items ?? [],
            causes,
        });
    }

    private async waitForBuild(args: BuildRefArgs) {
        const ref = resolveRef({ input: args.jobPath, buildOverride: args.buildNumber });

        if (!ref.buildNumber) {
            return this.text(
                "Need a buildNumber — pass it as an argument or use a URL containing /<build>/ in jobPath."
            );
        }

        const snap = await getStages(this.client, ref.jobPath, ref.buildNumber, { expand: true });
        const now = Date.now();
        const lines = ["Stages:"];

        for (const stage of snap.stages) {
            lines.push(`  ${formatStageLine(stage, now)}`);

            for (const branch of stage.stageFlowNodes ?? []) {
                lines.push(`    ├ ${formatStageLine(branch, now)}`);
            }
        }

        const cmd = `${toolCommand("jenkins mcp monitor")} "${ref.jobPath}" --build ${ref.buildNumber} --timeout 30m`;
        const isDone = snap.status !== "IN_PROGRESS";
        const elapsed = snap.startTimeMillis ? formatDuration(now - snap.startTimeMillis) : "?";
        const status = isDone
            ? `Build ${ref.buildNumber} already finished — ${statusBody(snap.status)} (${formatDuration(snap.durationMillis)}).`
            : `Build ${ref.buildNumber} is IN_PROGRESS (running ${elapsed}).`;

        return this.text({
            status,
            stageSummary: lines,
            suggestCommand: isDone ? undefined : cmd,
            runOptions: isDone
                ? undefined
                : {
                      bashBackground:
                          "Bash with run_in_background: true — single completion notification when the monitor exits. Click any stage notification to open the build in your default browser.",
                      monitorTool:
                          "Pass the command to the Monitor tool — every line on stdout becomes a notification. The command prints one line per stage result, error and the end; add --detail for every JSONL event, the ones in emitsEvents (see monitorFilterExamples).",
                  },
            emitsEvents: isDone
                ? undefined
                : [
                      { event: "start", description: "monitor started; carries job URL" },
                      { event: "snapshot", description: "initial full stage list at startup" },
                      { event: "stage", description: "top-level pipeline stage transition" },
                      {
                          event: "branch",
                          description: "inner stage step (shell script, library load, etc.) — high volume",
                      },
                      { event: "error", description: "poll/network error from the monitor itself" },
                      {
                          event: "end",
                          description:
                              'terminal — carries result: "SUCCESS" | "FAILED" | "UNSTABLE" | "ABORTED" | "NOT_EXECUTED" | "PAUSED_PENDING_INPUT" | "QUEUED"',
                      },
                  ],
            monitorFilterExamples: isDone
                ? undefined
                : {
                      default:
                          "no flag — one text line per stage result, error and the end ([stage] …, [error] …, [end] …)",
                      terminalOnly:
                          'add --detail, then grep -E --line-buffered \'"event":"end"\' — single notification when the build finishes',
                      everything:
                          "add --detail — every JSONL event line becomes a notification (chatty; can be auto-stopped)",
                  },
        });
    }
}

class JenkinsServerWithRun extends JenkinsServer {
    async run(): Promise<void> {
        await serveStdio({ name: "jenkins", server: this.getMcpServer(), transport: new StdioServerTransport() });
    }
}

export async function runMcp(): Promise<void> {
    const server = new JenkinsServerWithRun();
    await server.run();
}
