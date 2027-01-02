import { existsSync } from "node:fs";
import { basename, join, normalize } from "node:path";
import { env } from "@genesiscz/utils/env";

/** The folder of the pool's shims (`tools pool install`), also the one of another home. */
const SHIM_FOLDER = /[\\/]pool[\\/]bin[\\/]?$/;

/** PATH without the pool's shims, for a PATH that is saved for later or that must name the real programs. */
export function pathWithoutShims(path: string = env.getProcessEnv().PATH ?? ""): string {
    const separator = process.platform === "win32" ? ";" : ":";
    return (
        path
            .split(separator)
            // Compared normalized (`pool/bin/.` is the same folder), kept as written. An empty entry stays empty.
            .filter((folder) => !folder || !SHIM_FOLDER.test(normalize(folder)))
            .join(separator)
    );
}

/** The program of this name on PATH, never a shim of the pool. */
export function programOnPath(name: string, path?: string): string | null {
    return Bun.which(name, { PATH: pathWithoutShims(path) });
}

/**
 * The bun to save in a launchd job, a daemon task or a launcher. Not `process.execPath`: inside `tools …` that is a
 * `gt-<tool>` copy, and for a Homebrew bun it is a path with a version in it, which the next upgrade removes.
 */
export function bunProgram(): string {
    return programOnPath("bun") ?? lastingBun(process.execPath);
}

/**
 * The path of the running bun as it can be saved, for a PATH without one. Homebrew's versioned folder becomes the link
 * that an upgrade moves along. A `gt-<tool>` copy becomes the first bun at a usual place, and stays when there is none.
 */
export function lastingBun(running: string, exists: (path: string) => boolean = existsSync): string {
    const brew = /^(.*)\/Cellar\/bun\/[^/]+\/bin\/bun$/.exec(running);

    if (brew) {
        return `${brew[1]}/bin/bun`;
    }

    if (!basename(running).startsWith("gt-")) {
        return running;
    }

    const usual = [join(env.paths.getHome(), ".bun", "bin", "bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"];
    return usual.find(exists) ?? running;
}
