import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../mcp/client";
import { type TriggerClient, triggerJenkinsBuild } from "./trigger";

const BASE = "https://jenkins.example";
const QUEUE = "https://jenkins.example/queue/item/77/";

interface Call {
    method: "get" | "post";
    url: string;
    body?: string;
}

function fakeClient(options: {
    parameterDefinitions?: unknown[];
    jobStatus?: number;
    post: { status: number; location?: string };
    queue?: Array<{ status?: number; data: unknown }>;
}) {
    const calls: Call[] = [];
    const queue = [...(options.queue ?? [])];
    const client: TriggerClient = {
        async get(url) {
            calls.push({ method: "get", url });

            if (url.includes("/queue/item/")) {
                const next = queue.length > 1 ? queue.shift() : queue[0];

                return { status: next?.status ?? 200, data: next?.data ?? {} };
            }

            return {
                status: options.jobStatus ?? 200,
                data: { property: [{ parameterDefinitions: options.parameterDefinitions ?? [] }] },
            };
        },
        async post(url, body) {
            calls.push({ method: "post", url, body: body?.toString() });

            return {
                status: options.post.status,
                headers: options.post.location ? { location: options.post.location } : {},
            };
        },
    };

    return { client, calls };
}

const JOB = "job/app/job/MR-1";
const FAST = { queueWaitMs: 30, pollMs: 5 };

describe("triggerJenkinsBuild", () => {
    test("a parameterized job without parameters starts through buildWithParameters and returns the build number", async () => {
        const { client, calls } = fakeClient({
            parameterDefinitions: [{ name: "BRANCH_SPECIFIER" }],
            post: { status: 201, location: QUEUE },
            queue: [
                { data: { why: "Waiting for an executor" } },
                { data: { executable: { number: 33, url: "https://jenkins.example/job/app/33/" } } },
            ],
        });

        const result = await triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST);

        expect(calls.find((c) => c.method === "post")?.url).toBe(`/${JOB}/buildWithParameters`);
        expect(result).toEqual({
            endpoint: "buildWithParameters",
            state: "started",
            queueUrl: QUEUE,
            buildNumber: 33,
            buildUrl: "https://jenkins.example/job/app/33/",
        });
    });

    test("a job without parameters posts to build", async () => {
        const { client, calls } = fakeClient({
            post: { status: 201, location: QUEUE },
            queue: [{ data: { executable: { number: 5 } } }],
        });

        const result = await triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST);

        expect(calls.find((c) => c.method === "post")?.url).toBe(`/${JOB}/build`);
        expect(result.buildNumber).toBe(5);
    });

    test("given parameters go into the form and skip the job lookup", async () => {
        const { client, calls } = fakeClient({
            post: { status: 201, location: QUEUE },
            queue: [{ data: { executable: { number: 9 } } }],
        });

        await triggerJenkinsBuild(
            client,
            { jobPath: JOB, baseUrl: BASE, parameters: { RELEASE: true, BRANCH: "feat/x" } },
            FAST
        );

        const post = calls.find((c) => c.method === "post");
        expect(post?.url).toBe(`/${JOB}/buildWithParameters`);
        expect(post?.body).toBe("RELEASE=true&BRANCH=feat%2Fx");
        expect(calls.some((c) => c.url.includes("api/json?tree=property"))).toBe(false);
    });

    test("a refused trigger throws and does not claim success", async () => {
        const { client } = fakeClient({ post: { status: 400 } });

        await expect(triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST)).rejects.toThrow(
            "did not queue the build (HTTP 400)"
        );
    });

    test("a redirect that is not a queue item is a refusal", async () => {
        const { client } = fakeClient({ post: { status: 302, location: "https://jenkins.example/login" } });

        await expect(triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST)).rejects.toThrow("HTTP 302");
    });

    test("an unknown job throws", async () => {
        const { client } = fakeClient({ jobStatus: 404, post: { status: 201, location: QUEUE } });

        await expect(triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST)).rejects.toThrow(
            "HTTP 404 for the job"
        );
    });

    test("a build that stays in the queue comes back as queued with the reason", async () => {
        const { client } = fakeClient({
            post: { status: 201, location: QUEUE },
            queue: [{ data: { why: "Waiting for an executor" } }],
        });

        const result = await triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST);

        expect(result).toEqual({
            endpoint: "build",
            state: "queued",
            queueUrl: QUEUE,
            buildNumber: null,
            buildUrl: null,
            queueReason: "Waiting for an executor",
        });
    });

    test("a cancelled queue item throws", async () => {
        const { client } = fakeClient({
            post: { status: 201, location: QUEUE },
            queue: [{ data: { cancelled: true } }],
        });

        await expect(triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST)).rejects.toThrow("cancelled");
    });

    test("a 201 whose location is not a queue item is accepted but not followed", async () => {
        const { client, calls } = fakeClient({ post: { status: 201, location: "https://jenkins.example/job/app/" } });

        const result = await triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST);

        expect(result).toMatchObject({ state: "accepted", queueUrl: null });
        expect(calls.some((c) => c.method === "get" && c.url.includes("/job/app/api/json"))).toBe(false);
    });

    test("a 201 without a queue location is accepted but cannot be followed", async () => {
        const { client } = fakeClient({ post: { status: 201 } });

        const result = await triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST);

        expect(result.state).toBe("accepted");
        expect(result.queueUrl).toBeNull();
    });
});

describe("triggerJenkinsBuild queue location", () => {
    test("a queue item on another host is refused before any request goes there", async () => {
        const { client, calls } = fakeClient({
            post: { status: 201, location: "https://attacker.example/queue/item/77/" },
        });

        await expect(triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST)).rejects.toThrow(
            "Refusing to send Jenkins credentials"
        );
        expect(calls.some((c) => c.url.includes("attacker.example"))).toBe(false);
    });

    test("a queue read that outlives the deadline ends the wait as queued", async () => {
        const client: TriggerClient = {
            async get(url, config) {
                if (!url.includes("/queue/item/")) {
                    return { status: 200, data: { property: [] } };
                }

                return new Promise((_, reject) => {
                    config?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
                });
            },
            async post() {
                return { status: 201, headers: { location: QUEUE } };
            },
        };

        const startedAt = Date.now();
        const result = await triggerJenkinsBuild(client, { jobPath: JOB, baseUrl: BASE }, FAST);

        expect(result.state).toBe("queued");
        expect(Date.now() - startedAt).toBeLessThan(500);
    });
});

/** A Jenkins stand-in on a local port, reached through the real MCP client (createClient). */
function fakeJenkins(handler: (req: Request, path: string) => Response | Promise<Response>) {
    const requests: string[] = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            requests.push(`${req.method} ${url.pathname}`);

            return handler(req, url.pathname);
        },
    });
    const base = `http://127.0.0.1:${server.port}`;
    const client = createClient({ url: base, user: "alice", token: "test-token" });

    return { server, base, client, requests };
}

describe("triggerJenkinsBuild through the MCP client", () => {
    const servers: Array<{ stop(force?: boolean): unknown }> = [];

    afterEach(() => {
        for (const server of servers.splice(0)) {
            server.stop(true);
        }
    });

    test("a redirect that names the queue item is followed to the build number, not to the queue page", async () => {
        const jenkins = fakeJenkins((req, path) => {
            if (req.method === "POST") {
                return new Response(null, { status: 302, headers: { location: `${jenkins.base}/queue/item/77/` } });
            }

            if (path === "/queue/item/77/api/json") {
                return Response.json({ executable: { number: 5, url: `${jenkins.base}/job/app/job/MR-1/5/` } });
            }

            return Response.json({ property: [] });
        });
        servers.push(jenkins.server);

        const result = await triggerJenkinsBuild(jenkins.client, { jobPath: JOB, baseUrl: jenkins.base }, FAST);

        expect(result).toMatchObject({ state: "started", buildNumber: 5, endpoint: "build" });
        expect(jenkins.requests).toEqual([
            "GET /job/app/job/MR-1/api/json",
            "POST /job/app/job/MR-1/build",
            "GET /queue/item/77/api/json",
        ]);
    });

    test("a redirect to the sign-in page is a refusal and the page is not fetched", async () => {
        const jenkins = fakeJenkins((req) => {
            if (req.method === "POST") {
                return new Response(null, { status: 302, headers: { location: `${jenkins.base}/login?from=%2F` } });
            }

            return Response.json({ property: [] });
        });
        servers.push(jenkins.server);

        await expect(
            triggerJenkinsBuild(jenkins.client, { jobPath: JOB, baseUrl: jenkins.base }, FAST)
        ).rejects.toThrow("HTTP 302");
        expect(jenkins.requests.some((r) => r.includes("/login"))).toBe(false);
    });

    test("a queue location on another host gets no request and no credentials", async () => {
        const other = fakeJenkins(() => Response.json({ executable: { number: 1 } }));
        const jenkins = fakeJenkins((req) => {
            if (req.method === "POST") {
                return new Response(null, { status: 201, headers: { location: `${other.base}/queue/item/77/` } });
            }

            return Response.json({ property: [] });
        });
        servers.push(other.server, jenkins.server);

        await expect(
            triggerJenkinsBuild(jenkins.client, { jobPath: JOB, baseUrl: jenkins.base }, FAST)
        ).rejects.toThrow("Refusing to send Jenkins credentials");
        expect(other.requests).toEqual([]);
    });

    test("a queue read that hangs is cut off at the deadline and not retried", async () => {
        const jenkins = fakeJenkins(async (req, path) => {
            if (req.method === "POST") {
                return new Response(null, { status: 201, headers: { location: `${jenkins.base}/queue/item/77/` } });
            }

            if (path.startsWith("/queue/")) {
                await Bun.sleep(3_000);
            }

            return Response.json({ property: [] });
        });
        servers.push(jenkins.server);

        const startedAt = Date.now();
        const result = await triggerJenkinsBuild(
            jenkins.client,
            { jobPath: JOB, baseUrl: jenkins.base },
            { queueWaitMs: 200, pollMs: 50 }
        );

        expect(result.state).toBe("queued");
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        expect(jenkins.requests.filter((r) => r.startsWith("GET /queue/"))).toHaveLength(1);
    });
});
