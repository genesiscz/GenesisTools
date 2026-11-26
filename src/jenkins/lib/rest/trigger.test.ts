import { describe, expect, test } from "bun:test";
import { type TriggerClient, triggerJenkinsBuild } from "./trigger";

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

        const result = await triggerJenkinsBuild(client, { jobPath: JOB }, FAST);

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

        const result = await triggerJenkinsBuild(client, { jobPath: JOB }, FAST);

        expect(calls.find((c) => c.method === "post")?.url).toBe(`/${JOB}/build`);
        expect(result.buildNumber).toBe(5);
    });

    test("given parameters go into the form and skip the job lookup", async () => {
        const { client, calls } = fakeClient({
            post: { status: 201, location: QUEUE },
            queue: [{ data: { executable: { number: 9 } } }],
        });

        await triggerJenkinsBuild(client, { jobPath: JOB, parameters: { RELEASE: true, BRANCH: "feat/x" } }, FAST);

        const post = calls.find((c) => c.method === "post");
        expect(post?.url).toBe(`/${JOB}/buildWithParameters`);
        expect(post?.body).toBe("RELEASE=true&BRANCH=feat%2Fx");
        expect(calls.some((c) => c.url.includes("api/json?tree=property"))).toBe(false);
    });

    test("a refused trigger throws and does not claim success", async () => {
        const { client } = fakeClient({ post: { status: 400 } });

        await expect(triggerJenkinsBuild(client, { jobPath: JOB }, FAST)).rejects.toThrow(
            "did not queue the build (HTTP 400)"
        );
    });

    test("a redirect that is not a queue item is a refusal", async () => {
        const { client } = fakeClient({ post: { status: 302, location: "https://jenkins.example/login" } });

        await expect(triggerJenkinsBuild(client, { jobPath: JOB }, FAST)).rejects.toThrow("HTTP 302");
    });

    test("an unknown job throws", async () => {
        const { client } = fakeClient({ jobStatus: 404, post: { status: 201, location: QUEUE } });

        await expect(triggerJenkinsBuild(client, { jobPath: JOB }, FAST)).rejects.toThrow("HTTP 404 for the job");
    });

    test("a build that stays in the queue comes back as queued with the reason", async () => {
        const { client } = fakeClient({
            post: { status: 201, location: QUEUE },
            queue: [{ data: { why: "Waiting for an executor" } }],
        });

        const result = await triggerJenkinsBuild(client, { jobPath: JOB }, FAST);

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

        await expect(triggerJenkinsBuild(client, { jobPath: JOB }, FAST)).rejects.toThrow("cancelled");
    });

    test("a 201 without a queue location is accepted but cannot be followed", async () => {
        const { client } = fakeClient({ post: { status: 201 } });

        const result = await triggerJenkinsBuild(client, { jobPath: JOB }, FAST);

        expect(result.state).toBe("accepted");
        expect(result.queueUrl).toBeNull();
    });
});
