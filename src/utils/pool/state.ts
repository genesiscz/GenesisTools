import { existsSync, readFileSync } from "node:fs";
import { getGenesisToolsConfigPath } from "@genesiscz/utils/GenesisTools/config";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { parsePolicy } from "@genesiscz/utils/power/policy";
import { readSharedSnapshot } from "@genesiscz/utils/power/reading";
import type { PowerPolicy } from "@genesiscz/utils/power/types";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { modesOf, type PoolState, type ReadPolicy, readPoolPolicy } from "./policy";
import { type ChosenMode, modeSignals, type RoomNow, roomNow } from "./room";
import { readTrial } from "./trial";

/** Every waiter of these 5 s uses one reading of the Mac. */
const READING_MS = 5_000;

export const poolDir = (...parts: string[]): string => genesisToolsDir("pool", ...parts);
export const ticketsDir = (): string => poolDir("tickets");
/** While this file exists every shim runs its program at once, and a waiter goes on within a second. Not in a trial. */
export const offFile = (): string => poolDir("off");
export const chosenFile = (): string => poolDir("chosen.json");

/** The pool knows only macOS: its class is `taskpolicy`, and its presence and power readings are the Mac's. */
export const isPoolSupported = (): boolean => process.platform === "darwin";
/** Whether the pool lets this session through. A session with a trial takes its turns while the pool is off for the others. */
export const isSwitchedOff = (session = ""): boolean => existsSync(offFile()) && readTrial(session) === null;

export interface PoolConfig extends ReadPolicy {
    power: PowerPolicy;
}

/** `pool` and `power` of the GenesisTools config. A config that does not parse means off, with the reason. */
export function readPoolConfig(path = getGenesisToolsConfigPath()): PoolConfig {
    let root: unknown = {};
    let problem: string | null = null;

    try {
        root = SafeJSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error, path }, "pool: the config could not be read");
            problem = `${path} does not parse`;
        }
    }

    const keys = typeof root === "object" && root !== null ? new Map(Object.entries(root)) : new Map<string, unknown>();
    const read = readPoolPolicy(keys.get("pool"));
    return { ...read, problem: problem ?? read.problem, power: parsePolicy(keys.get("power")).policy };
}

/** The state for one session: that of the config, or that of its trial while the pool is off for all others. */
export function stateFor(session: string, { policy, problem }: PoolConfig): PoolState {
    if (problem) {
        return "off";
    }

    const isOff = policy.state === "off" || existsSync(offFile());
    return isOff ? (readTrial(session)?.state ?? "off") : policy.state;
}

export function readChosen(path = chosenFile()): ChosenMode | null {
    try {
        const value: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
        return isChosen(value) ? value : null;
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error, path }, "pool: the chosen mode could not be read");
        }

        return null;
    }
}

function isChosen(value: unknown): value is ChosenMode {
    return (
        typeof value === "object" &&
        value !== null &&
        "mode" in value &&
        typeof value.mode === "string" &&
        "until" in value &&
        (value.until === null || typeof value.until === "number") &&
        "by" in value &&
        (value.by === "owner" || value.by === "agent")
    );
}

/**
 * The mode of this moment and what it gives away. A command that only shows passes `keep: false`: the reading that the
 * waiters share stays as it was.
 */
export async function readRoom(
    config: PoolConfig = readPoolConfig(),
    { keep = true }: { keep?: boolean } = {}
): Promise<RoomNow> {
    const signals = modeSignals(modesOf(config.policy), config.power);
    const mac = await readSharedSnapshot(signals, { path: poolDir("mac.json"), maxAgeMs: READING_MS, keep });
    return roomNow({ policy: config.policy, power: config.power, mac, chosen: readChosen(), now: Date.now() });
}
