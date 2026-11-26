import type { TriggerClient } from "./trigger";

export interface StopBuildResult {
    /** `stopped`: the build is no longer running. `stopping`: Jenkins accepted the stop and the build still runs. `notRunning`: it had finished already, so no stop was sent. */
    state: "stopped" | "stopping" | "notRunning";
    buildNumber: number | null;
    buildUrl: string | null;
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
    building?: boolean;
    result?: string | null;
    number?: number;
    url?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function readBuild(client: TriggerClient, jobPath: string, build: string): Promise<BuildInfo> {
    const res = await client.get(`/${jobPath}/${build}/api/json?tree=building,result,number,url`);

    if (res.status !== 200) {
        throw new Error(`Jenkins answered HTTP ${res.status} for build ${build} of ${jobPath}`);
    }

    return (res.data ?? {}) as BuildInfo;
}

/**
 * The shared client lets every status below 500 through, so the answer is checked here: a refused stop (403, 404)
 * throws. A build that is not running is reported as such and no stop is sent. Jenkins stops a build in the
 * background, so the build is read again for up to `stopWaitMs` to report whether it left the running state.
 */
export async function stopJenkinsBuild(
    client: TriggerClient,
    { jobPath, buildNumber }: { jobPath: string; buildNumber: string },
    { stopWaitMs = 5_000, pollMs = 500 }: StopBuildOptions = {}
): Promise<StopBuildResult> {
    const before = await readBuild(client, jobPath, buildNumber);
    const describe = (info: BuildInfo, httpStatus: number | null): Omit<StopBuildResult, "state"> => ({
        buildNumber: info.number ?? null,
        buildUrl: info.url ?? null,
        building: info.building === true,
        result: info.result ?? null,
        httpStatus,
    });

    if (before.building !== true) {
        return { state: "notRunning", ...describe(before, null) };
    }

    const res = await client.post(`/${jobPath}/${buildNumber}/stop`);

    if (res.status >= 400) {
        throw new Error(`Jenkins refused to stop the build (HTTP ${res.status}): ${jobPath}/${buildNumber}`);
    }

    const deadline = Date.now() + stopWaitMs;
    let after = before;

    while (true) {
        after = await readBuild(client, jobPath, buildNumber);

        if (after.building !== true) {
            return { state: "stopped", ...describe(after, res.status) };
        }

        if (Date.now() >= deadline) {
            break;
        }

        await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    }

    return { state: "stopping", ...describe(after, res.status) };
}
