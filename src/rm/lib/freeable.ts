import { lstatSync } from "node:fs";
import { ensureBinary } from "@app/du/lib/engine";
import type { ClonesizeResult } from "@app/du/lib/types";
import { resolveCloneIdHex, type WalkError, walkFiles } from "@genesiscz/utils/fs/disk-usage";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { getCloneRefCount, getFsType, getPrivateSize } from "@genesiscz/utils/macos/apfs";

/** A scan that runs longer is given up: the request keeps its size alone. */
export const FREEABLE_DEADLINE_MS = 120_000;

const YIELD_EVERY = 2000;

/**
 * The engine in its own process, so the deadline can end it (an FFI call blocks the event loop and cannot be
 * aborted). Never `--include-cloud`; `auto` performance follows the load.
 */
async function scanTree(path: string, timeoutMs: number): Promise<ClonesizeResult | null> {
    const proc = Bun.spawn([ensureBinary(), "--format", "json", "--performance", "auto", "--freeable", path], {
        stdout: "pipe",
        stderr: "ignore",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
    });
    const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

    if (code !== 0) {
        logger.debug({ path, code, signal: proc.signalCode }, "rm: the size scan did not finish");
        return null;
    }

    return SafeJSON.parse(text, { strict: true }) as ClonesizeResult;
}

export interface FreeableDeps {
    platform: NodeJS.Platform;
    fsType: (path: string) => string | null;
    scan: (path: string, timeoutMs: number) => Promise<ClonesizeResult | null>;
    deadlineMs: number;
}

const DEFAULT_DEPS: FreeableDeps = {
    platform: process.platform,
    fsType: getFsType,
    scan: scanTree,
    deadlineMs: FREEABLE_DEADLINE_MS,
};

/**
 * The bytes of the tree the engine counts as freed but that stay: it cannot see a second holder of blocks that two
 * files inside the tree share, nor a hard link's name outside it (measured 2026-12-29: two clones of an outside file
 * read as 64 MB freeable and free nothing). Null past the deadline or when a folder cannot be read.
 */
async function heldOutside(root: string, deadlineAt: number): Promise<number | null> {
    const links = new Map<number, { nlink: number; names: number; alloc: number }>();
    const families = new Map<string, { path: string; files: number; shared: number }>();
    let unread: WalkError | null = null;
    let seen = 0;

    for (const entry of walkFiles(root, {
        onError: (error) => {
            unread ??= error;
        },
    })) {
        seen++;

        if (seen % YIELD_EVERY === 0) {
            if (Date.now() >= deadlineAt) {
                return null;
            }

            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        const stat = lstatSync(entry.path);

        if (stat.nlink > 1) {
            const link = links.get(stat.ino);

            if (link) {
                link.names++;
                continue;
            }

            links.set(stat.ino, { nlink: stat.nlink, names: 1, alloc: entry.allocated });
        }

        const own = entry.privateSize ?? getPrivateSize(entry.path);
        const id = own !== null && own < entry.allocated ? resolveCloneIdHex(entry) : "";

        if (id !== "") {
            const family = families.get(id) ?? { path: entry.path, files: 0, shared: 0 };
            family.files++;
            family.shared = Math.max(family.shared, entry.allocated - (own ?? 0));
            families.set(id, family);
        }
    }

    if (unread) {
        return null;
    }

    let held = 0;

    for (const link of links.values()) {
        held += link.names < link.nlink ? link.alloc : 0;
    }

    for (const family of families.values()) {
        // One file of a family inside is already in the engine's `outside_shared_bytes`.
        if (family.files > 1 && (getCloneRefCount(family.path) ?? 0) > family.files) {
            held += family.shared;
        }
    }

    return held;
}

/**
 * What deleting `location` gives back: null on another OS, on a volume that is not APFS, when the engine cannot
 * compile or read the whole tree, and past the deadline.
 */
export async function measureFreeable(location: string, overrides: Partial<FreeableDeps> = {}): Promise<number | null> {
    const deps = { ...DEFAULT_DEPS, ...overrides };

    if (deps.platform !== "darwin") {
        logger.debug({ location }, "rm: no freeable size off macOS");
        return null;
    }

    try {
        if (deps.fsType(location) !== "apfs") {
            logger.debug({ location }, "rm: no freeable size off APFS");
            return null;
        }

        const stat = lstatSync(location);

        if (!stat.isDirectory()) {
            // A file's private blocks are the freed ones, and another name keeps them all.
            return !stat.isFile() ? null : stat.nlink > 1 ? 0 : getPrivateSize(location);
        }

        const deadlineAt = Date.now() + deps.deadlineMs;
        const scan = await deps.scan(location, deps.deadlineMs);

        if (
            !scan ||
            scan.unique_allocated_bytes === undefined ||
            scan.denied_dirs ||
            scan.denied_files ||
            scan.skipped_cloud?.length ||
            scan.skipped_mounts?.length
        ) {
            logger.debug({ location }, "rm: the scan could not read the whole tree; no freeable size");
            return null;
        }

        const held = await heldOutside(location, deadlineAt);

        if (held === null) {
            logger.debug({ location }, "rm: could not check for holders outside the tree in time");
            return null;
        }

        return Math.max(0, scan.unique_allocated_bytes - (scan.outside_shared_bytes ?? 0) - held);
    } catch (error) {
        logger.debug({ location, error }, "rm: could not tell what a delete frees");
        return null;
    }
}
