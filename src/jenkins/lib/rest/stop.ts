import { logger } from "@genesiscz/utils/logger";
import { getBeforeDeadline, type TriggerClient } from "./trigger";

export interface StopBuildResult {
    /**
     * `stopped`: the build is no longer running. `stopping`: Jenkins accepted the stop and the build still runs.
     * `unconfirmed`: Jenkins accepted the stop, but no read before the deadline named the build's running state.
     * `notRunning`: it had finished already, so no stop was sent.
     */
    state: "stopped" | "stopping" | "unconfirmed" | "notRunning";
    buildNumber: number | null;
    buildUrl: string | null;
    /** The last running state Jenkins reported. */
    building: boolean;
    /** The build's result as Jenkins words it (`ABORTED` after a stop), null while it runs. */
    result: string | null;
    /** The HTTP status of the stop request, null when nothing was sent. */
    httpStatus: number | null;
}

export interface StopBuildOptions {
    /** How long to wait for a stopped build to leave the running state. */
    stopWaitMs?: number;
    pollMs?: number;
}

interface BuildInfo {
    building: boolean;
    result?: string | null;
    number?: number;
    url?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A redirect to Jenkins' sign-in page (`/login?from=...` or the security realm's own login), not the page a stop sends you back to. */
function isSignInRedirect(location: string): boolean {
    try {
        const url = new URL(location, "http://jenkins.invalid");

        return (
            /\/securityRealm\/commenceLogin\/?$/.test(url.pathname) ||
            (/\/login\/?$/.test(url.pathname) && url.searchParams.has("from"))
        );
    } catch {
        return false;
    }
}

const SIGN_IN_PATH = /\/(login|securityRealm|oauth2?)(\/|$)/i;

/** A stop answered with a redirect to a sign-in page was not accepted (the redirect is not followed). */
function redirectsToSignIn(location: unknown): boolean {
    if (typeof location !== "string") {
        return false;
    }

    try {
        return SIGN_IN_PATH.test(new URL(location, "http://jenkins.invalid/").pathname);
    } catch (error) {
        logger.debug({ error, location }, "jenkins: the Location of a stop answer is not a URL");
        return false;
    }
}

/** The build's status, or null when the answer has no boolean `building` (a sign-in page, a partial body). */
function parseBuild(res: { status: number; data: unknown }, jobPath: string, build: string): BuildInfo | null {
    if (res.status !== 200) {
        throw new Error(`Jenkins answered HTTP ${res.status} for build ${build} of ${jobPath}`);
    }

    const data = res.data as Partial<BuildInfo> | null;

    if (!data || typeof data !== "object" || typeof data.building !== "boolean") {
        return null;
    }

    return data as BuildInfo;
}

/**
 * The shared client lets every status below 500 through, so the answer is checked here: a refused stop (403, 404)
 * throws. A build that is not running is reported as such and no stop is sent. Jenkins stops a build in the
 * background, so the build is read again for up to `stopWaitMs` (each read is cut off at that deadline) to report
 * whether it left the running state.
 */
export async function stopJenkinsBuild(
    client: TriggerClient,
    { jobPath, buildNumber }: { jobPath: string; buildNumber: string },
    { stopWaitMs = 5_000, pollMs = 500 }: StopBuildOptions = {}
): Promise<StopBuildResult> {
    const statusUrl = `/${jobPath}/${buildNumber}/api/json?tree=building,result,number,url`;
    const before = parseBuild(await client.get(statusUrl), jobPath, buildNumber);
    const describe = (info: BuildInfo, httpStatus: number | null): Omit<StopBuildResult, "state"> => ({
        buildNumber: info.number ?? null,
        buildUrl: info.url ?? null,
        building: info.building,
        result: info.result ?? null,
        httpStatus,
    });

    if (!before) {
        throw new Error(
            `Jenkins did not say whether build ${buildNumber} of ${jobPath} runs (no boolean "building"); no stop was sent`
        );
    }

    if (!before.building) {
        return { state: "notRunning", ...describe(before, null) };
    }

    const res = await client.post(`/${jobPath}/${buildNumber}/stop`, undefined, { maxRedirects: 0 });

    if (res.status >= 400) {
        throw new Error(`Jenkins refused to stop the build (HTTP ${res.status}): ${jobPath}/${buildNumber}`);
    }

    const location = typeof res.headers?.location === "string" ? res.headers.location : "";

    if (res.status >= 300 && isSignInRedirect(location)) {
        throw new Error(
            `Jenkins redirected the stop to its sign-in page (HTTP ${res.status} -> ${location}): ${jobPath}/${buildNumber}`
        );
    }

    if (res.status >= 300 && redirectsToSignIn(res.headers.location)) {
        throw new Error(`Jenkins sent the stop to a sign-in page (HTTP ${res.status}): ${jobPath}/${buildNumber}`);
    }

    const deadline = Date.now() + stopWaitMs;
    let after: BuildInfo | null = null;

    while (true) {
        const read = await getBeforeDeadline(client, statusUrl, deadline);

        if (!read) {
            break;
        }

        const info = parseBuild(read, jobPath, buildNumber);

        if (info) {
            after = info;

            if (!info.building) {
                return { state: "stopped", ...describe(info, res.status) };
            }
        }

        if (Date.now() >= deadline) {
            break;
        }

        await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    }

    return after
        ? { state: "stopping", ...describe(after, res.status) }
        : { state: "unconfirmed", ...describe(before, res.status) };
}
