import { logger } from "@genesiscz/utils/logger";
import { byTenPercent, type ProgressListener } from "@genesiscz/utils/progress";

const { log } = logger.scoped("mcp-progress");

interface ProgressRequest {
    params: { _meta?: { progressToken?: string | number } };
}

interface ProgressChannel {
    mcpReq: {
        notify(notification: {
            method: "notifications/progress";
            params: { progressToken: string | number; progress: number; total: number; message: string };
        }): Promise<void>;
    };
}

/**
 * Sends the progress of a tool call to the client that asked for it with a token; undefined when it did not ask. MCP
 * wants a number that only grows, so the steps of a call are counted on: step two at 40% is 1.4.
 */
export function mcpProgress(request: ProgressRequest, { mcpReq }: ProgressChannel): ProgressListener | undefined {
    const progressToken = request.params._meta?.progressToken;

    if (progressToken === undefined) {
        return undefined;
    }

    const steps: string[] = [];

    return byTenPercent(({ message, done, total }) => {
        if (!steps.includes(message)) {
            steps.push(message);
        }

        const progress = steps.indexOf(message) + (total > 0 ? Math.min(1, done / total) : 0);
        void mcpReq
            .notify({
                method: "notifications/progress",
                params: { progressToken, progress, total: steps.length, message },
            })
            .catch((error: unknown) => log.debug({ error }, "a progress notice was not sent"));
    });
}
