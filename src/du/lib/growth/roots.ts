import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { defaultDbPath, getMeta, openIndexDbForRead } from "../index/db";
import { IndexError } from "../index/types";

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

function isDirectory(path: string): boolean {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** One folder is inside the other on the same disk, so both walks would count its bytes. A walk stops at a mount. */
function overlaps(a: string, b: string): boolean {
    const [outer, inner] = a.length < b.length ? [a, b] : [b, a];
    const prefix = outer.endsWith(sep) ? outer : `${outer}${sep}`;
    return inner.startsWith(prefix) && isDirectory(outer) && statSync(outer).dev === statSync(inner).dev;
}

/** The real path of a folder that may be watched beside `others`. */
function addable(path: string, others: readonly string[]): string {
    const real = realpathSync(path);

    if (!isDirectory(real)) {
        throw new IndexError("usage", `${path} is not a folder.`);
    }

    const other = others.find((candidate) => candidate !== real && overlaps(candidate, real));

    if (other) {
        throw new IndexError(
            "usage",
            `${real} and ${other} overlap, so their growth would count twice. Remove one of them first.`
        );
    }

    return real;
}

export async function growthRoots(storage = new Storage("du")): Promise<GrowthRoot[]> {
    const saved = await storage.getConfigValue<string[]>(ROOTS_KEY);
    const paths = (saved ?? defaultRootPaths()).filter((path) => isDirectory(path)).map((path) => realpathSync(path));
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
        const next = [...new Set(saved.map(known))].filter((path) => !removed.has(path));

        for (const path of change.add ?? []) {
            const real = addable(path, next);

            if (!removed.has(real) && !next.includes(real)) {
                next.push(real);
            }
        }

        await storage.setConfigValue(ROOTS_KEY, next);
    }

    return growthRoots(storage);
}
