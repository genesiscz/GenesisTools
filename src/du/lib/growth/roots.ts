import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { Storage } from "@genesiscz/utils/storage";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { defaultDbPath } from "../index/db";

export interface GrowthRoot {
    path: string;
    /** Its own index. The home folder uses the default one, which the Disk Manager reads too. */
    db: string;
}

const ROOTS_KEY = "growthRoots";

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

/** One file name per root: `/private/tmp` becomes `private-tmp.db`. */
export function rootDbPath(path: string): string {
    const home = env.paths.getHome();

    if (path === home || (existsSync(home) && path === realpathSync(home))) {
        return defaultDbPath();
    }

    const name = path.replace(/^\/+|\/+$/g, "").replace(/[^A-Za-z0-9._-]+/g, "-") || "root";
    return join(toolDataDir("du"), "roots", `${name}.db`);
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
        const removed = new Set((change.remove ?? []).map((path) => (existsSync(path) ? realpathSync(path) : path)));
        const current = (await growthRoots(storage)).map((root) => root.path);
        const next = [...current, ...(change.add ?? []).map((path) => realpathSync(path))];
        await storage.setConfigValue(
            ROOTS_KEY,
            [...new Set(next)].filter((path) => !removed.has(path))
        );
    }

    return growthRoots(storage);
}
