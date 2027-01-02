import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { defaultDbPath, getMeta, openIndexDbForRead } from "../index/db";

export interface GrowthRoot {
    path: string;
    /** Its own index. The home folder uses the default one, which the Disk Manager reads too. */
    db: string;
}

const ROOTS_KEY = "growthRoots";
const log = logger.child({ component: "du:growth" });

/** `/private/var/folders/6w/6sns…/T` is one of the user's two temp folders; its parent holds both. */
function userTempParent(): string | null {
    const temp = realpathSync(tmpdir());
    return temp.startsWith("/private/var/folders/") ? dirname(temp) : null;
}

/** Where a disk fills on a developer's Mac: the home folder, the temp folders, and Xcode's shared data. */
export function defaultRootPaths(): string[] {
    return [env.paths.getHome(), "/private/tmp", userTempParent(), "/Library/Developer"].filter(
        (path): path is string => path !== null && existsSync(path)
    );
}

/** An index made under the name without a hash belongs to this root only when it says so. */
function indexesRoot(db: string, path: string): boolean {
    if (!existsSync(db)) {
        return false;
    }

    try {
        const handle = openIndexDbForRead(db);

        try {
            return getMeta(handle, "root") === path;
        } finally {
            handle.close();
        }
    } catch (err) {
        log.debug({ err, db }, "growth: an older root index cannot be read");
        return false;
    }
}

/**
 * One file name per root: `/private/tmp` becomes `private-tmp-<hash>.db`. The hash keeps `/work/a-b` and `/work/a/b`
 * apart, which the readable part alone does not. An index already made under the name without it stays in use.
 */
export function rootDbPath(path: string): string {
    const home = env.paths.getHome();

    if (path === home || (existsSync(home) && path === realpathSync(home))) {
        return defaultDbPath();
    }

    const name = path.replace(/^\/+|\/+$/g, "").replace(/[^A-Za-z0-9._-]+/g, "-") || "root";
    const plain = join(toolDataDir("du"), "roots", `${name}.db`);

    if (indexesRoot(plain, path)) {
        return plain;
    }

    const hash = createHash("sha1").update(path).digest("hex").slice(0, 8);
    return join(toolDataDir("du"), "roots", `${name}-${hash}.db`);
}

export async function growthRoots(storage = new Storage("du")): Promise<GrowthRoot[]> {
    const saved = await storage.getConfigValue<string[]>(ROOTS_KEY);
    const paths = (saved ?? defaultRootPaths()).filter((path) => existsSync(path)).map((path) => realpathSync(path));
    return [...new Set(paths)].map((path) => ({ path, db: rootDbPath(path) }));
}

export async function changeGrowthRoots(
    change: { add?: string[]; remove?: string[]; reset?: boolean },
    storage = new Storage("du")
): Promise<GrowthRoot[]> {
    if (change.reset) {
        await storage.atomicConfigUpdate<Record<string, unknown>>((config) => {
            delete config[ROOTS_KEY];
        });
    }

    if (change.add?.length || change.remove?.length) {
        const known = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));
        // From the saved list, not from growthRoots: that one leaves out a volume that is not connected right now.
        const saved = (await storage.getConfigValue<string[]>(ROOTS_KEY)) ?? defaultRootPaths();
        const removed = new Set((change.remove ?? []).map(known));
        const next = [...saved.map(known), ...(change.add ?? []).map((path) => realpathSync(path))];
        await storage.setConfigValue(
            ROOTS_KEY,
            [...new Set(next)].filter((path) => !removed.has(path))
        );
    }

    return growthRoots(storage);
}
