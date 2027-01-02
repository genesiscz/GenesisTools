import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { logger } from "@genesiscz/utils/logger";
import {
    dropTrials,
    isPoolSupported,
    kindsOf,
    type PoolConfig,
    poolDir,
    readPoolConfig,
    shimPrograms,
    withPoolLock,
} from "@genesiscz/utils/pool";
import { binDir, installedFile } from "@genesiscz/utils/pool/shell-path";
import { endStepBack } from "@genesiscz/utils/pool/step-back";
import { bunProgram, programOnPath } from "@genesiscz/utils/process/program-on-path";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import type { BunPlugin } from "bun";
import { checkShims, STAND_IN } from "./check";
import { renderBlock, renderPassThrough, renderShim, withBlock } from "./shim";
import { WATCH_END, watcherPath } from "./watch-end";

/**
 * The files that get the block. A login shell runs `path_helper`, which moves the folder back, so one file is not
 * enough. A login bash reads the first of `.bash_profile`, `.bash_login` and `.profile` that is there. Only `.zshenv`
 * is made when it is missing: a new `.bash_profile` would hide a `.profile`.
 */
export const SHELL_FILES = [
    ".zshenv",
    ".zprofile",
    ".zshrc",
    ".bash_profile",
    ".bash_login",
    ".profile",
    ".bashrc",
] as const;

export { binDir };
export const frontPath = (): string => poolDir("front.js");

const LATE_LOAD = 'requireModule("proper-lockfile")';

/**
 * Beside the built file there is no `node_modules`, so nothing may be loaded at run time: the shared logger does that
 * with pino (`front-logger.ts` takes its place), and the file lock with its arbiter, which goes into the file.
 */
const allInOneFile: BunPlugin = {
    name: "pool-front",
    setup(builder) {
        builder.onResolve({ filter: /^@genesiscz\/utils\/logger$/ }, () => ({
            path: join(moduleDir(import.meta), "front-logger.ts"),
        }));
        builder.onLoad({ filter: /[\\/]path-arbitration\.ts$/ }, async ({ path }) => {
            const text = await Bun.file(path).text();

            if (!text.includes(LATE_LOAD)) {
                throw new Error(`${path} loads its arbiter in another way now: ${LATE_LOAD} is not there`);
            }

            return { contents: text.replace(LATE_LOAD, 'require("proper-lockfile")'), loader: "ts" };
        });
    },
};

/** The front as one file, so a broken checkout or an old worktree changes nothing for a command that asks. */
export async function buildFront(): Promise<string> {
    const root = moduleDir(import.meta);
    const built = await Bun.build({
        entrypoints: [join(root, "..", "front.ts")],
        target: "bun",
        minify: { syntax: true, whitespace: true },
        tsconfig: join(root, "..", "..", "..", "tsconfig.json"),
        plugins: [allInOneFile],
    });

    if (!built.success || built.outputs.length === 0) {
        throw new Error(`The front of the pool did not build: ${built.logs.map(String).join("; ")}`);
    }

    return await built.outputs[0].text();
}

/** Each shim by its program, as the config of this moment gives it. */
export function shimTexts(config: PoolConfig = readPoolConfig(), home = poolDir()): Map<string, string> {
    const kinds = kindsOf(config.policy);
    const bun = bunProgram();
    return new Map(
        shimPrograms(kinds).map((program) => [
            program,
            renderShim({ program, kinds, home, bun, saved: programOnPath(program) }),
        ])
    );
}

/** The programs that the check runs in the place of the real ones. */
function writeStandIns(dir: string): string {
    mkdirSync(dir, { recursive: true });

    for (const program of shimPrograms(kindsOf(readPoolConfig().policy))) {
        atomicWriteFileSync(join(dir, program), STAND_IN, { mode: 0o755 });
    }

    return dir;
}

export interface InstallResult {
    programs: string[];
    /** The shell files that changed now. */
    files: string[];
}

/**
 * Writes the front and the shims, and no shell file, so nobody meets them yet. The new shims run in a scratch folder
 * first, and an old shim is replaced only when they pass. The state of the pool does not change: while it is off, every
 * shim runs its program at once. Answers the programs.
 */
export async function writeShims(standIns = writeStandIns(poolDir("check", "real"))): Promise<string[]> {
    if (!isPoolSupported()) {
        throw new Error("The pool works on macOS only: its class is the taskpolicy of macOS.");
    }

    const config = readPoolConfig();
    const front = await buildFront();
    const problems = await checkShims({ front, kinds: kindsOf(config.policy), real: standIns });

    if (problems.length > 0) {
        throw new Error(`Nothing was installed, because the new shims failed their check: ${problems.join("; ")}`);
    }

    return await withPoolLock(() => {
        // Read again: `on` or `off` can run while the front builds, and the `off` file follows what is saved now.
        const saved = readPoolConfig();
        mkdirSync(binDir(), { recursive: true });

        if (saved.policy.state === "off") {
            atomicWriteFileSync(poolDir("off"), "");
        }

        atomicWriteFileSync(frontPath(), front);
        atomicWriteFileSync(watcherPath(), WATCH_END);
        const shims = shimTexts(saved);

        for (const [program, text] of shims) {
            atomicWriteFileSync(join(binDir(), program), text, { mode: 0o755 });
        }

        return [...shims.keys()];
    });
}

/** `writeShims`, and the block that puts them on the PATH of every agent. */
export async function installPool(userHome = env.paths.getHome(), standIns?: string): Promise<InstallResult> {
    const programs = await writeShims(standIns);
    const files = writeBlocks(userHome, renderBlock(binDir()));
    // Last: the hooks of the agents put the shims on the PATH of a session from now on.
    atomicWriteFileSync(installedFile(), "");
    return { programs, files };
}

/** Takes the block away and leaves small files in the place of the shims that only find the real program. */
export async function uninstallPool(userHome = env.paths.getHome()): Promise<InstallResult> {
    return await withPoolLock(() => {
        const names = shimPrograms(kindsOf(readPoolConfig().policy));
        const programs = names.filter((name) => existsSync(join(binDir(), name)));
        atomicWriteFileSync(poolDir("off"), "");
        dropTrials("all");
        endStepBack();
        rmSync(installedFile(), { force: true });

        for (const program of programs) {
            atomicWriteFileSync(join(binDir(), program), renderPassThrough(program, programOnPath(program)), {
                mode: 0o755,
            });
        }

        return { programs, files: writeBlocks(userHome, null) };
    });
}

export function readShellFile(path: string): string | null {
    try {
        return readFileSync(path, "utf8");
    } catch (error) {
        if (isMissingFileError(error)) {
            return null;
        }

        throw error;
    }
}

/** Puts one shell file back as it was; false when that fails too. */
function restore({ path, before }: { path: string; before: string | null }): boolean {
    try {
        if (before === null) {
            unlinkSync(path);
        } else {
            atomicWriteFileSync(path, before);
        }

        return true;
    } catch (error) {
        logger.warn({ error, path }, "pool: a shell file could not be put back");
        return false;
    }
}

/** Every new text first, then the writes: a file that cannot be changed leaves all of them as they were. */
function writeBlocks(userHome: string, block: string | null): string[] {
    const changes = SHELL_FILES.flatMap((name) => {
        const path = join(userHome, name);
        const before = readShellFile(path);

        if (before === null && (block === null || name !== ".zshenv")) {
            return [];
        }

        try {
            const after = withBlock(before ?? "", block);
            return after === before ? [] : [{ name, path, before, after }];
        } catch (error) {
            const why = error instanceof Error ? error.message : String(error);
            throw new Error(`${path}: ${why} No shell file was changed.`, { cause: error });
        }
    });

    const written: typeof changes = [];

    try {
        for (const change of changes) {
            atomicWriteFileSync(change.path, change.after, { backup: change.before !== null });
            written.push(change);
        }
    } catch (error) {
        const kept = written.filter((change) => !restore(change)).map(({ name }) => name);
        const why = error instanceof Error ? error.message : String(error);
        const state = kept.length > 0 ? `These stay changed: ${kept.join(", ")}.` : "No shell file was changed.";
        throw new Error(`${why} ${state}`, { cause: error });
    }

    return changes.map(({ name }) => name);
}

/** Removes the file that switches every shim off. */
export function clearOffFile(): void {
    try {
        unlinkSync(poolDir("off"));
    } catch (error) {
        if (!isMissingFileError(error)) {
            throw error;
        }
    }
}
