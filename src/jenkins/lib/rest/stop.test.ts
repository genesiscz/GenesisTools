import { describe, expect, test } from "bun:test";
import { stopJenkinsBuild } from "./stop";
import type { TriggerClient } from "./trigger";

interface Call {
    method: "get" | "post";
    url: string;
}

function fakeClient(options: {
    reads: Array<{ status?: number; data?: unknown }>;
    post?: { status: number; location?: string };
}) {
    const calls: Call[] = [];
    const reads = [...options.reads];
    const client: TriggerClient = {
        async get(url) {
            calls.push({ method: "get", url });
            const next = reads.length > 1 ? reads.shift() : reads[0];

            return { status: next?.status ?? 200, data: next?.data ?? {} };
        },
        async post(url) {
            calls.push({ method: "post", url });

            return {
                status: options.post?.status ?? 200,
                headers: options.post?.location ? { location: options.post.location } : {},
            };
        },
    };

    return { client, calls };
}

const JOB = "job/app/job/main";
const RUNNING = { number: 41, building: true, result: null, url: "https://jenkins.example/job/app/41/" };
const ABORTED = { ...RUNNING, building: false, result: "ABORTED" };
const FAST = { stopWaitMs: 30, pollMs: 5 };

describe("stopJenkinsBuild", () => {
    test("a running build is stopped and reported with its result", async () => {
        const { client, calls } = fakeClient({ reads: [{ data: RUNNING }, { data: ABORTED }] });

        const result = await stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST);

        expect(calls.find((c) => c.method === "post")?.url).toBe(`/${JOB}/41/stop`);
        expect(result).toEqual({
            state: "stopped",
            buildNumber: 41,
            buildUrl: "https://jenkins.example/job/app/41/",
            building: false,
            result: "ABORTED",
            httpStatus: 200,
        });
    });

    test("a build that still runs after the wait is reported as stopping", async () => {
        const { client } = fakeClient({ reads: [{ data: RUNNING }] });

        const result = await stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST);

        expect(result.state).toBe("stopping");
        expect(result.building).toBe(true);
        expect(result.httpStatus).toBe(200);
    });

    test("a finished build gets no stop request", async () => {
        const { client, calls } = fakeClient({ reads: [{ data: { ...RUNNING, building: false, result: "SUCCESS" } }] });

        const result = await stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST);

        expect(calls.some((c) => c.method === "post")).toBe(false);
        expect(result).toMatchObject({ state: "notRunning", result: "SUCCESS", httpStatus: null });
    });

    test("a refused stop throws and does not claim success", async () => {
        const { client } = fakeClient({ reads: [{ data: RUNNING }], post: { status: 403 } });

        await expect(stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST)).rejects.toThrow(
            "refused to stop the build (HTTP 403)"
        );
    });

    test("a redirect to the sign-in page is a refusal, not an accepted stop", async () => {
        const { client } = fakeClient({
            reads: [{ data: RUNNING }],
            post: { status: 302, location: "https://jenkins.example/login?from=%2Fjob%2F41" },
        });

        await expect(stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST)).rejects.toThrow("sign-in");
    });

    test("a redirect back to the instance is the stop acknowledgement", async () => {
        const { client } = fakeClient({
            reads: [{ data: RUNNING }, { data: ABORTED }],
            post: { status: 302, location: "https://jenkins.example/" },
        });

        const result = await stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST);

        expect(result).toMatchObject({ state: "stopped", httpStatus: 302 });
    });

    test("a redirect to a job named like a sign-in page is the stop acknowledgement", async () => {
        const { client } = fakeClient({
            reads: [{ data: RUNNING }, { data: ABORTED }],
            post: { status: 302, location: "https://jenkins.example/job/login/" },
        });

        expect(await stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST)).toMatchObject({
            state: "stopped",
        });
    });

    test("a refused stop names no part of the sign-in redirect", async () => {
        const { client } = fakeClient({
            reads: [{ data: RUNNING }],
            post: { status: 302, location: "https://jenkins.example/login?from=%2Fjob%2F41&state=s3cr3t" },
        });
        const error = await stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST).catch(
            (caught: unknown) => caught
        );

        expect(String(error)).toContain("sign-in");
        expect(String(error)).not.toContain("s3cr3t");
    });

    test("an unknown build throws before any stop is sent", async () => {
        const { client, calls } = fakeClient({ reads: [{ status: 404 }] });

        await expect(stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "99" }, FAST)).rejects.toThrow("HTTP 404");
        expect(calls.some((c) => c.method === "post")).toBe(false);
    });
});

describe("stopJenkinsBuild with answers it cannot read", () => {
    test("an answer without a boolean building throws before any stop is sent", async () => {
        const { client, calls } = fakeClient({ reads: [{ data: "<html>Sign in</html>" }] });

        await expect(stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST)).rejects.toThrow(
            "no stop was sent"
        );
        expect(calls.some((c) => c.method === "post")).toBe(false);
    });

    test("reads after the stop without a boolean building report an unconfirmed stop", async () => {
        const { client } = fakeClient({ reads: [{ data: RUNNING }, { data: { number: 41 } }] });

        const result = await stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST);

        expect(result).toMatchObject({ state: "unconfirmed", building: true, httpStatus: 200 });
    });

    test("a read that outlives the deadline ends the wait as unconfirmed", async () => {
        let reads = 0;
        const client: TriggerClient = {
            async get(_url, config) {
                reads++;

                if (reads === 1) {
                    return { status: 200, data: RUNNING };
                }

                return new Promise((_, reject) => {
                    config?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
                });
            },
            async post() {
                return { status: 302, headers: {} };
            },
        };

        const startedAt = Date.now();
        const result = await stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST);

        expect(result).toMatchObject({ state: "unconfirmed", httpStatus: 302 });
        expect(Date.now() - startedAt).toBeLessThan(500);
    });

    test("a stop that redirects to the sign-in page is refused", async () => {
        const client: TriggerClient = {
            async get() {
                return { status: 200, data: RUNNING };
            },
            async post() {
                return {
                    status: 302,
                    headers: { location: "https://jenkins.example/login?from=%2Fjob%2Fapp%2Fjob%2Fmain%2F41%2Fstop" },
                };
            },
        };

        await expect(stopJenkinsBuild(client, { jobPath: JOB, buildNumber: "41" }, FAST)).rejects.toThrow(/sign-in/);
    });
});
