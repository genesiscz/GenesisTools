import { assertOnInstance } from "./client";
import { deriveQueueApiUrl, QUEUE_ITEM, triggerAccepted } from "./rebuild";

/** What `triggerJenkinsBuild` and `stopJenkinsBuild` need from the shared axios client. A test passes a fake. */
export interface TriggerClient {
    get(
        url: string,
        config?: { signal?: AbortSignal; maxRedirects?: number }
    ): Promise<{ status: number; data: unknown }>;
    post(
        url: string,
        body?: URLSearchParams,
        config?: { maxRedirects?: number }
    ): Promise<{ status: number; headers: { [key: string]: unknown } }>;
}

export interface TriggerBuildResult {
    endpoint: "build" | "buildWithParameters";
    /** `started`: the build has a number. `queued`: still in the queue. `accepted`: Jenkins answered 201 with no queue item to follow. */
    state: "started" | "queued" | "accepted";
    queueUrl: string | null;
    buildNumber: number | null;
    buildUrl: string | null;
    /** Why a queued item waits, as Jenkins words it. */
    queueReason?: string;
}

export interface TriggerBuildOptions {
    /** How long to follow the queue item to a build number. */
    queueWaitMs?: number;
    pollMs?: number;
}

interface QueueItem {
    cancelled?: boolean;
    why?: string | null;
    executable?: { number?: number; url?: string };
}

interface JobParameterInfo {
    property?: Array<{ parameterDefinitions?: unknown[] } | null>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One GET of a polling loop, cut off at the loop's deadline (the client's own timeout and retries included).
 * Null when the deadline passed before Jenkins answered. Redirects are not followed, so the credentials stay on the
 * URL that was checked.
 */
export async function getBeforeDeadline(
    client: TriggerClient,
    url: string,
    deadline: number
): Promise<{ status: number; data: unknown } | null> {
    const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));

    try {
        return await client.get(url, { signal, maxRedirects: 0 });
    } catch (error) {
        if (signal.aborted) {
            return null;
        }

        throw error;
    }
}

async function jobHasParameters(client: TriggerClient, jobPath: string): Promise<boolean> {
    const res = await client.get(`/${jobPath}/api/json?tree=property[parameterDefinitions[name]]`);

    if (res.status !== 200) {
        throw new Error(`Jenkins answered HTTP ${res.status} for the job ${jobPath}`);
    }

    const info = res.data as JobParameterInfo | null;

    return (info?.property ?? []).some(
        (p) => Array.isArray(p?.parameterDefinitions) && p.parameterDefinitions.length > 0
    );
}

/**
 * Jenkins answers a POST to `/build` of a parameterized job with a 4xx and queues nothing, and the shared client
 * lets every status below 500 through. So the answer is checked here: a build counts as triggered only when Jenkins
 * names its queue item. A parameterized job without `parameters` starts with its default values. The POST follows
 * no redirect, so a redirect that names the queue item is seen as one. The queue item must sit on the Jenkins at
 * `baseUrl`: the client sends the Jenkins user and token with every request.
 */
export async function triggerJenkinsBuild(
    client: TriggerClient,
    { jobPath, parameters, baseUrl }: { jobPath: string; parameters?: Record<string, unknown>; baseUrl: string },
    { queueWaitMs = 15_000, pollMs = 1_000 }: TriggerBuildOptions = {}
): Promise<TriggerBuildResult> {
    const form = new URLSearchParams();

    for (const [key, value] of Object.entries(parameters ?? {})) {
        form.append(key, String(value));
    }

    const withParameters = form.size > 0 || (await jobHasParameters(client, jobPath));
    const endpoint = withParameters ? "buildWithParameters" : "build";
    const res = await client.post(`/${jobPath}/${endpoint}`, form, { maxRedirects: 0 });
    const header = res.headers.location;
    const location = typeof header === "string" ? header : undefined;

    if (!triggerAccepted({ status: res.status, location })) {
        const where = location ? ` -> ${location}` : "";
        throw new Error(`Jenkins did not queue the build (HTTP ${res.status}${where}): ${jobPath}/${endpoint}`);
    }

    if (!location) {
        return { endpoint, state: "accepted", queueUrl: null, buildNumber: null, buildUrl: null };
    }

    const item = new URL(assertOnInstance(baseUrl, location));

    if (!QUEUE_ITEM.test(item.pathname)) {
        return { endpoint, state: "accepted", queueUrl: null, buildNumber: null, buildUrl: null };
    }

    item.search = "";
    item.hash = "";
    const queueApi = deriveQueueApiUrl(item.href);
    const deadline = Date.now() + queueWaitMs;
    let reason: string | undefined;

    while (true) {
        const item = await getBeforeDeadline(client, queueApi, deadline);

        if (!item) {
            break;
        }

        const body = item.status === 200 ? (item.data as QueueItem | null) : null;

        if (body?.cancelled) {
            throw new Error(`The queue item was cancelled before the build started: ${location}`);
        }

        if (body?.executable?.number) {
            return {
                endpoint,
                state: "started",
                queueUrl: location,
                buildNumber: body.executable.number,
                buildUrl: body.executable.url ?? null,
            };
        }

        reason = body?.why ?? reason;

        if (Date.now() >= deadline) {
            break;
        }

        await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    }

    return { endpoint, state: "queued", queueUrl: location, buildNumber: null, buildUrl: null, queueReason: reason };
}
