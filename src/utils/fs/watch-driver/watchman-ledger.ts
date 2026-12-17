import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";

const log = logger.child({ component: "watchman-ledger" });

/** One Watchman root that a GenesisTools process added: `watch-project` made it, it was not in `watch-list` before. */
export interface LedgerRoot {
    /** Epoch ms. */
    addedAt: number;
    /** Epoch ms of the last open, answer or close by any GenesisTools process. */
    lastUsedAt: number;
}

interface LedgerFile {
    version: 1;
    roots: Record<string, LedgerRoot>;
}

/** The roots GenesisTools added to the Watchman daemon, so it can release them; a root another program added is never in it. */
export interface WatchmanLedger {
    read(): Record<string, LedgerRoot>;
    /** A root this process just added. */
    record(root: string, now: number): void;
    /** Marks a root in use; a root not in the ledger stays out (another program added it). */
    touch(root: string, now: number): void;
    forget(roots: readonly string[]): void;
}

function isLedgerRoot(value: unknown): value is LedgerRoot {
    return (
        typeof value === "object" &&
        value !== null &&
        "addedAt" in value &&
        typeof value.addedAt === "number" &&
        "lastUsedAt" in value &&
        typeof value.lastUsedAt === "number"
    );
}

/** The default ledger file: `~/.genesis-tools/watch-driver/watchman-roots.json`. */
export function watchmanLedgerPath(): string {
    return toolDataDir("watch-driver", "watchman-roots.json");
}

/**
 * The ledger as a JSON file, read and written whole on each change (a few hundred bytes). Writes go through a temporary
 * file and a rename, so a reader never sees half a file. Two processes that change it in the same moment can lose one
 * change; a lost entry only means that root is not released, which is the behaviour without a ledger.
 */
export function fileLedger(path: string = watchmanLedgerPath()): WatchmanLedger {
    const load = (): Record<string, LedgerRoot> => {
        let text: string;

        try {
            text = readFileSync(path, "utf8");
        } catch (error) {
            // No file yet is the normal first run; anything else (a folder in its place, no permission) is logged.
            if (!isMissingFileError(error)) {
                log.warn({ error, path }, "The Watchman ledger could not be read; it counts as empty");
            }

            return {};
        }

        try {
            const parsed: unknown = SafeJSON.parse(text, { strict: true });
            const roots = typeof parsed === "object" && parsed !== null && "roots" in parsed ? parsed.roots : undefined;

            if (typeof roots !== "object" || roots === null) {
                return {};
            }

            const kept: Record<string, LedgerRoot> = {};

            for (const [root, entry] of Object.entries(roots)) {
                if (isLedgerRoot(entry)) {
                    kept[root] = { addedAt: entry.addedAt, lastUsedAt: entry.lastUsedAt };
                }
            }

            return kept;
        } catch (error) {
            log.warn({ error, path }, "the watchman ledger is unreadable; it starts empty");
            return {};
        }
    };

    const save = (roots: Record<string, LedgerRoot>): void => {
        const file: LedgerFile = { version: 1, roots };
        const temporary = `${path}.${process.pid}.tmp`;

        try {
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(temporary, `${SafeJSON.stringify(file, null, 2)}\n`);
            renameSync(temporary, path);
        } catch (error) {
            log.warn({ error, path }, "the watchman ledger could not be written");
        }
    };

    return {
        read: load,
        record(root, now) {
            const roots = load();
            roots[root] = { addedAt: roots[root]?.addedAt ?? now, lastUsedAt: now };
            save(roots);
        },
        touch(root, now) {
            const roots = load();
            const entry = roots[root];

            if (!entry) {
                return;
            }

            entry.lastUsedAt = Math.max(entry.lastUsedAt, now);
            save(roots);
        },
        forget(gone) {
            if (gone.length === 0) {
                return;
            }

            const roots = load();

            for (const root of gone) {
                delete roots[root];
            }

            save(roots);
        },
    };
}

/** A ledger in memory, for a test or a benchmark. */
export function memoryLedger(initial: Record<string, LedgerRoot> = {}): WatchmanLedger {
    const roots = new Map(Object.entries(initial).map(([root, entry]) => [root, { ...entry }]));
    return {
        read: () => Object.fromEntries([...roots].map(([root, entry]) => [root, { ...entry }])),
        record(root, now) {
            roots.set(root, { addedAt: roots.get(root)?.addedAt ?? now, lastUsedAt: now });
        },
        touch(root, now) {
            const entry = roots.get(root);

            if (entry) {
                entry.lastUsedAt = Math.max(entry.lastUsedAt, now);
            }
        },
        forget(gone) {
            for (const root of gone) {
                roots.delete(root);
            }
        },
    };
}
