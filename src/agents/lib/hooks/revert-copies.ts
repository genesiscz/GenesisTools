import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, type Stats, statSync, symlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { cloneOrCopy } from "@genesiscz/utils/fs/clone";
import { type GitRead, hookStatusArgs, runGitSync } from "@genesiscz/utils/git/hook-status";
import { parseStatusPorcelainV2Z, type StatusEntry } from "@genesiscz/utils/git/porcelain";
import type { WorktreeOverwrite } from "@genesiscz/utils/shell/rules/types";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { makePrivateDir } from "./diff/private-dir";
import { hookDiag } from "./log";

/** Above either limit the copy is not made and the command stays blocked: a hook must end in a moment. */
export const MAX_COPY_FILES = 200;
export const MAX_COPY_BYTES = 100_000_000;
/** How long a copy stays; the next save removes the older ones. */
export const COPY_DAYS = 14;

interface FileOf {
    /** The top folder of the worktree. */
    root: string;
    /** Relative to `root`, as git prints it. */
    path: string;
}

export interface CopyPlan {
    /** The folder this command's copies go to. It does not exist yet. */
    dir: string;
    /** Files whose working copy is in no commit. */
    work: FileOf[];
    /** Files whose staged version differs from both the commit and the working copy, and is replaced as well. */
    staged: FileOf[];
}

/** What a revert would destroy: nothing, files that can be copied first, or something this check cannot answer. */
export type OverwriteCheck = { kind: "clean" } | { kind: "copy"; plan: CopyPlan } | { kind: "unsure"; reason: string };

export function revertCopiesRoot(): string {
    return toolDataDir("agents", "revert-copies");
}

/** Null for a path with nothing at it. Any other failure throws. */
function statOf(path: string): Stats | null {
    return lstatSync(path, { throwIfNoEntry: false }) ?? null;
}

function isFolder(path: string): boolean {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** The uncommitted changes at the paths a revert names, read without a lock on the index. */
function changesAt({ folder, paths, fromRef }: WorktreeOverwrite): GitRead<string> {
    // Git walks a whole folder for its ignored files (node_modules), so only paths that name single files ask for them.
    const ignored = fromRef && paths !== null && !paths.some((path) => isFolder(resolve(folder, path)));

    return runGitSync(
        folder,
        [
            ...hookStatusArgs({ trackedOnly: !fromRef }),
            ...(fromRef ? ["--untracked-files=all"] : []),
            ...(ignored ? ["--ignored=matching"] : []),
            "--",
            // Without a path a status in a subfolder still reads the whole repository.
            ...(paths ?? []),
        ],
        undefined,
        [0]
    );
}

/** Which versions of one entry the revert destroys. A version that stays in the index or a commit is not lost. */
function lostVersions(entry: StatusEntry, resetsIndex: boolean): { work: boolean; staged: boolean } {
    if (entry.kind !== "changed" && entry.kind !== "renamed") {
        return { work: true, staged: false };
    }

    const workChanged = entry.worktree !== ".";
    const stagedChanged = resetsIndex && entry.index !== ".";
    return { work: workChanged || stagedChanged, staged: workChanged && stagedChanged && entry.index !== "D" };
}

/**
 * Looks at the files the reverts of one command write over. It reads only, so a diagnostic may call it;
 * `saveCopies` writes. The answer is about the files before the command starts: what the command itself writes and
 * then reverts is its own experiment.
 */
export function checkOverwrites(overwrites: readonly WorktreeOverwrite[]): OverwriteCheck {
    const work = new Map<string, FileOf>();
    const staged = new Map<string, FileOf>();
    let bytes = 0;

    try {
        for (const overwrite of overwrites) {
            const status = changesAt(overwrite);

            if (!status.ok) {
                return { kind: "unsure", reason: `git status failed in ${overwrite.folder} (${status.detail.trim()})` };
            }

            const { entries } = parseStatusPorcelainV2Z(status.value);

            if (entries.length === 0) {
                continue;
            }

            const top = runGitSync(overwrite.folder, ["rev-parse", "--show-toplevel"], undefined, [0]);
            const root = top.ok ? top.value.replace(/\r?\n$/, "") : "";

            if (!isAbsolute(root)) {
                return { kind: "unsure", reason: `git names no worktree for ${overwrite.folder}` };
            }

            for (const entry of entries) {
                const lost = lostVersions(entry, overwrite.resetsIndex);
                const absolute = join(root, entry.path);
                const stat = lost.work ? statOf(absolute) : null;

                // A folder here is a submodule or another repository, which a checkout does not write into.
                if (stat && !work.has(absolute) && (stat.isFile() || stat.isSymbolicLink())) {
                    work.set(absolute, { root, path: entry.path });
                    bytes += stat.size;
                }

                if (lost.staged) {
                    staged.set(absolute, { root, path: entry.path });
                }
            }
        }
    } catch (err) {
        hookDiag("Could not check the files a revert writes over", { err });
        return { kind: "unsure", reason: `the files could not be read (${String(err)})` };
    }

    const files = work.size + staged.size;

    if (files === 0) {
        return { kind: "clean" };
    }

    if (files > MAX_COPY_FILES || bytes > MAX_COPY_BYTES) {
        const limit = `${MAX_COPY_FILES} files or ${MAX_COPY_BYTES / 1_000_000} MB`;
        return {
            kind: "unsure",
            reason: `${files} changed files (${Math.ceil(bytes / 1_000_000)} MB) are more than the hook copies aside (${limit})`,
        };
    }

    const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "");
    const dir = join(revertCopiesRoot(), `${stamp}-${randomBytes(3).toString("hex")}`);
    return { kind: "copy", plan: { dir, work: [...work.values()], staged: [...staged.values()] } };
}

/** One folder per worktree inside the copy, named like it; a second worktree of the same name gets a number. */
function folderNames(plan: CopyPlan): Map<string, string> {
    const names = new Map<string, string>();

    for (const { root } of [...plan.work, ...plan.staged]) {
        if (!names.has(root)) {
            const taken = new Set(names.values());
            const base = basename(root) || "root";
            let name = base;

            for (let n = 2; taken.has(name); n++) {
                name = `${base}-${n}`;
            }

            names.set(root, name);
        }
    }

    return names;
}

/** The files of a plan as the note names them: the first few, relative to the folder of the copy. */
export function describePlan(plan: CopyPlan, shown = 5): string {
    const names = folderNames(plan);
    const files = [
        ...plan.work.map(({ root, path }) => `${names.get(root)}/${path}`),
        ...plan.staged.map(({ root, path }) => `${names.get(root)}.staged/${path}`),
    ];
    const more = files.length > shown ? ` and ${files.length - shown} more` : "";
    return `${plan.dir}/ holds ${files.slice(0, shown).join(", ")}${more}`;
}

/** Makes the copies. Null when every file is saved, else why not; the command must then stay blocked. */
export function saveCopies(plan: CopyPlan): string | null {
    const names = folderNames(plan);

    try {
        removeOldCopies();
        const refused = makePrivateDir(plan.dir);

        if (refused) {
            return refused;
        }

        for (const { root, path } of plan.work) {
            const source = join(root, path);
            const destination = join(plan.dir, names.get(root) ?? "", path);
            mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });

            if (lstatSync(source).isSymbolicLink()) {
                symlinkSync(readlinkSync(source), destination);
            } else {
                cloneOrCopy({ source, destination, mode: 0o600, mayCopy: true });
            }
        }

        for (const root of new Set(plan.staged.map((file) => file.root))) {
            const files = plan.staged.filter((file) => file.root === root).map((file) => file.path);
            const prefix = `${join(plan.dir, `${names.get(root)}.staged`)}/`;
            const run = runGitSync(root, ["checkout-index", `--prefix=${prefix}`, "--", ...files], undefined, [0]);

            if (!run.ok) {
                return `git checkout-index failed: ${run.detail.trim()}`;
            }
        }

        return null;
    } catch (err) {
        hookDiag("Could not copy the files a revert writes over", { err, dir: plan.dir });
        return String(err);
    }
}

function removeOldCopies(): void {
    const root = revertCopiesRoot();
    let names: string[];

    try {
        names = readdirSync(root);
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            hookDiag("Could not list the revert copies", { err, root });
        }

        return;
    }

    for (const name of names) {
        // Only folders this module made: the date in the name is the time of the save.
        const saved = /^(\d{4}-\d{2}-\d{2})T\d{6}-[0-9a-f]{6}$/.exec(name);

        if (!saved || Date.now() - Date.parse(saved[1]) < (COPY_DAYS + 1) * 86_400_000) {
            continue;
        }

        try {
            rmSync(join(root, name), { recursive: true, force: true });
        } catch (err) {
            hookDiag("Could not remove an old revert copy", { err, name });
        }
    }
}
