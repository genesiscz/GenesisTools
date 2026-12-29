import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { readLiveServiceEntry } from "@genesiscz/utils/rpc/service-entry";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";

/** Takes what was chosen in the service, so that the command line and an agent use the same queue and limits. */
export async function takeInService(params: Record<string, unknown>): Promise<unknown> {
    const { clipsServiceDir, launchClipsService } = await import("../service/service");
    const launch = await launchClipsService();

    if (launch.status === "failed") {
        throw new Error(`The clips service did not start. Look at it with \`${toolCommand("clips serve")}\`.`);
    }

    const entry = readLiveServiceEntry(clipsServiceDir());

    if (!entry) {
        throw new Error("The clips service is not running.");
    }

    const client = await RpcSocketClient.connect({
        socket: entry.socket,
        logScope: "clips-browse",
        label: "clips service",
    });

    try {
        return await client.call("browse.take", params);
    } finally {
        client.close();
    }
}
