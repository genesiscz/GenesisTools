import { existsSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";

/**
 * `~/.genesis-tools/<segments>`. The root is `GENESIS_TOOLS_HOME` when it is set (tests sandbox
 * it there) and the real home otherwise, so production paths are unchanged.
 *
 * Imports no logger: a hook entrypoint on every Bash call can use it without paying for `Storage`.
 */
export function genesisToolsDir(...segments: string[]): string {
    return join(env.tools.getHome(), ".genesis-tools", ...segments);
}

/**
 * `<home>/.genesis-tools/<segments>` under an explicit home: a sandbox, a fixture, a benchmark arm. Code
 * that means the user's own tree calls `genesisToolsDir` instead, so the GENESIS_TOOLS_HOME override and
 * the test sandbox always apply. Every `.genesis-tools` path is built by this file (lint rule
 * `no-hand-joined-genesis-tools`).
 */
export function genesisToolsDirIn(home: string, ...segments: string[]): string {
    return join(home, ".genesis-tools", ...segments);
}

/** `~/.genesis-tools/<tool>/<segments>`: the directory `new Storage(tool).getBaseDir()` returns. */
export function toolDataDir(tool: string, ...segments: string[]): string {
    return genesisToolsDir(tool, ...segments);
}

const ROOT_IN_PATH = /[\\/]\.genesis-tools[\\/]/gu;
/** `/x`, `C:\x`, `C:/x` or `\\server\share`. */
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u;

/**
 * A path that was saved below another home (a copied or a moved one, a new Mac) as the same path below this one. It
 * stays as it is when only the old one is there.
 */
export function inThisHome(path: string): string {
    // A command line ("/bin/tool --out /home/.genesis-tools/x") also starts like a path, and it is none.
    const isPath = ABSOLUTE.test(path) && !/\s(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(path);
    const marker = isPath ? [...path.matchAll(ROOT_IN_PATH)].at(-1) : undefined;

    if (!marker) {
        return path;
    }

    // A backslash is a separator in a Windows path only; in any other it is part of a name.
    const separator = path.startsWith("/") ? "/" : /[\\/]/u;
    const here = genesisToolsDir(...path.slice(marker.index + marker[0].length).split(separator));
    return here === path || existsSync(here) || !existsSync(path) ? here : path;
}
