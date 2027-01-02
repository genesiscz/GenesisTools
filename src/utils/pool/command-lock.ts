import { mkdirSync } from "node:fs";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { poolDir } from "./state";

/** A holder reads and writes a few small files, so a longer wait is a fault. */
const LOCK_MS = 10_000;

/**
 * One writer at a time for what a process of the pool reads and then writes: the state with its `off` file, the choice
 * by hand and the trials.
 */
export async function withPoolLock<T>(work: () => T | Promise<T>): Promise<T> {
    mkdirSync(poolDir(), { recursive: true });
    return await withFileLock(poolDir("commands.lock"), async () => await work(), LOCK_MS);
}
