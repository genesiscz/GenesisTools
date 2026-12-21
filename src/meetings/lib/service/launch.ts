import { launchService, type ServiceLaunch } from "@genesiscz/utils/rpc/service-host";
import { toolDataDir } from "@genesiscz/utils/storage/root";

/** `<genesis-tools root>/meetings-service`: service.json, the socket and the pid claim (the store's folder is records only). */
export function meetingsServiceDir(): string {
    return toolDataDir("meetings-service");
}

/** Starts the Meetings service in its own process, or answers the one that runs. */
export function launchMeetingsService(options: { idle?: boolean } = {}): Promise<ServiceLaunch> {
    return launchService({
        dir: meetingsServiceDir(),
        command: ["meetings", "serve", ...(options.idle === false ? ["--no-idle"] : [])],
        gates: toolDataDir("meetings", "start-gates"),
        label: "meetings service",
        // Its launch lines join the service's own (`[meetings-service]`), as its start and stop lines do.
        logScope: "meetings-service",
    });
}
