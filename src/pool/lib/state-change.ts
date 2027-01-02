import { mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { getGenesisToolsStorage } from "@genesiscz/utils/GenesisTools/config";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    type ChosenMode,
    chosenFile,
    dropTrials,
    offFile,
    type PoolState,
    readChosen,
    readPoolConfig,
    withPoolLock,
} from "@genesiscz/utils/pool";
import { endStepBack } from "@genesiscz/utils/pool/step-back";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { clearOffFile } from "./install";

/** Saves the state. The `off` file goes first and comes first: it is what the shims and the waiters look at. */
export async function setPoolState(state: PoolState): Promise<void> {
    const { problem } = readPoolConfig();

    if (problem) {
        throw new Error(`The key "pool" of the config does not parse, so the state was not changed: ${problem}`);
    }

    await withPoolLock(async () => {
        if (state === "off") {
            mkdirSync(dirname(offFile()), { recursive: true });
            atomicWriteFileSync(offFile(), "");
            dropTrials("all");
            endStepBack();
        }

        await getGenesisToolsStorage().setConfigValue("pool.state", state);

        if (state !== "off") {
            clearOffFile();
        }
    });
}

/** Saves the minutes without a key or the pointer after which nobody counts as at the Mac. */
export async function setAwayAfter(minutes: number): Promise<void> {
    const { problem } = readPoolConfig();

    if (problem) {
        throw new Error(`The key "pool" of the config does not parse, so nothing was changed: ${problem}`);
    }

    await withPoolLock(async () => {
        await getGenesisToolsStorage().setConfigValue("pool.awayAfterMinutes", minutes);
    });
}

export type Choice = { ok: true; chosen: ChosenMode } | { ok: false; stays: ChosenMode };

/** Chooses a mode by hand. An agent never ends a choice of the owner: that one stays until its time is over. */
export async function chooseMode(wanted: ChosenMode, now?: number): Promise<Choice> {
    return await withPoolLock((): Choice => {
        const before = readChosen();
        const isOpen = before !== null && (before.until === null || before.until > (now ?? Date.now()));

        if (wanted.by === "agent" && isOpen && before.by === "owner") {
            return { ok: false, stays: before };
        }

        mkdirSync(dirname(chosenFile()), { recursive: true });
        atomicWriteFileSync(chosenFile(), SafeJSON.stringify(wanted));
        return { ok: true, chosen: wanted };
    });
}

export function forgetChoice(): void {
    try {
        unlinkSync(chosenFile());
    } catch (error) {
        if (!isMissingFileError(error)) {
            throw error;
        }
    }
}
