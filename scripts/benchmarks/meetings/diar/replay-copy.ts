import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { execTool } from "@genesiscz/utils/cli/tools";

const REMOVE_TIMEOUT_MS = 120_000;

/** Deletes a replay copy through `tools rm`, with the user's own trash and rules, not those of the scratch home. */
export async function removeReplayCopy(replay: string): Promise<void> {
    const result = await execTool(["rm", "--now", replay], {
        env: { GENESIS_TOOLS_HOME: homedir() },
        timeout: REMOVE_TIMEOUT_MS,
    });
    // `tools rm` can also file a request for the user and leave the folder: only its absence proves the removal.
    if (existsSync(replay)) {
        throw new Error(result.stderr || result.stdout || `tools rm exited ${result.exitCode}`);
    }
}

/**
 * What happens to the copy of a store after its replay: removed when the result is saved, kept when the run failed or
 * the caller asked for it. A copy costs the disk several GB as the finish writes into it. A clean-up that fails is
 * reported and never fails the run, whose result is already saved.
 */
export async function settleReplayCopy(input: {
    replay: string;
    /** The result file is written and says that the run did not fail. */
    saved: boolean;
    keep: boolean;
    remove?: (replay: string) => Promise<void>;
}): Promise<{ removed: boolean; text: string }> {
    const { replay, saved, keep, remove = removeReplayCopy } = input;
    if (!saved) {
        return { removed: false, text: `the run failed, its replay copy stays: ${replay}` };
    }

    if (keep) {
        return { removed: false, text: `replay copy kept (--keep-replay): ${replay}` };
    }

    try {
        await remove(replay);
        return { removed: true, text: "result saved, replay copy removed" };
    } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        return { removed: false, text: `result saved, but its replay copy could not be removed (${why}): ${replay}` };
    }
}
