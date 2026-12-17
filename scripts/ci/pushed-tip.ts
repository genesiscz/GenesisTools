#!/usr/bin/env bun
/**
 * A checkout of the pushed commit for the pre-push stages that read files: the personal-data probe, biome, the
 * dashboard lint, the typecheck and the CI guards. Before 2026-12-10 they read the working tree, so a fix that sat
 * uncommitted let a push pass whose commit those stages would have refused, and CI reported it later.
 *
 * The hook calls this only when the checkout differs from the pushed commit: a tracked file differs, or an untracked
 * file that a stage reads exists. A push from a clean checkout runs the stages in the checkout and never starts this.
 *
 * The checkout of the pushed commit is one shared clone per repository at `<git common dir>/genesis-pre-push-tip`,
 * kept between pushes. The next push writes only the files that differ from the commit it checked last, and the
 * clone keeps its own typecheck build info. Its `node_modules` folders hold one link per package into the pushing
 * checkout's, except a workspace link (`@genesiscz/utils -> ../../src/utils`), which points at the clone's own copy:
 * a link to the checkout's copy would read the files on disk again.
 *
 *   bun scripts/ci/pushed-tip.ts prepare <sha> <owner pid>   prints the clone's folder on its last line
 *   bun scripts/ci/pushed-tip.ts release <owner pid>
 *
 * One push uses the clone at a time. `prepare` claims `<clone>.owner` for the hook's shell (its pid, command and
 * start time), waits while another live push holds it, and takes over a claim whose process is gone.
 */
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { env } from "@genesiscz/utils/env";
import { clearPidFile, inspectPidFile, readPidRecord, writePidFile } from "@genesiscz/utils/process/pidfile";

export const TIP_FOLDER = "genesis-pre-push-tip";

/** How long a push waits for another push that holds the clone before it gives up. */
const CLAIM_WAIT_MS = 15 * 60_000;
const CLAIM_POLL_MS = 1_000;
/** An empty or unreadable claim may be a write in progress; after this long it is stale. */
const EMPTY_CLAIM_GRACE_MS = 2_000;
/** One git call; a checkout of the whole tree into a new clone is the longest. */
const GIT_TIMEOUT_MS = 180_000;

/**
 * Variables that point git at another repository. Git sets `GIT_DIR` for its hooks, and a git call in the clone that
 * kept it would read and write the pushing checkout instead.
 */
export const FOREIGN_GIT_VARIABLES = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
] as const;

function gitEnv(): Record<string, string | undefined> {
    const result = { ...env.getProcessEnv() };

    for (const key of FOREIGN_GIT_VARIABLES) {
        delete result[key];
    }

    return result;
}

interface GitResult {
    ok: boolean;
    out: string;
    err: string;
}

function git(args: string[], cwd: string): GitResult {
    const proc = Bun.spawnSync(["git", ...args], {
        cwd,
        env: gitEnv(),
        stdout: "pipe",
        stderr: "pipe",
        timeout: GIT_TIMEOUT_MS,
    });

    return { ok: proc.exitCode === 0, out: proc.stdout.toString().trim(), err: proc.stderr.toString().trim() };
}

function mustGit(args: string[], cwd: string): string {
    const result = git(args, cwd);

    if (!result.ok) {
        throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.err || "no message"}`);
    }

    return result.out;
}

function isInside(path: string, folder: string): boolean {
    return path === folder || path.startsWith(`${folder}${sep}`);
}

/** The clone's folder for the repository that holds `checkout`. */
export function tipFolder(checkout: string): string {
    return join(mustGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], checkout), TIP_FOLDER);
}

function claimPath(tip: string): string {
    return `${tip}.owner`;
}

/** Wait until the clone is free, then claim it for `owner`. A claim whose process is gone or was replaced is stale. */
export async function claimTip(tip: string, owner: number, waitMs = CLAIM_WAIT_MS): Promise<void> {
    const claim = claimPath(tip);
    const deadline = Date.now() + waitMs;
    let emptySince: number | null = null;
    let told = false;

    for (;;) {
        try {
            writePidFile(claim, { pid: owner, exclusive: true });
            return;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                throw error;
            }
        }

        const state = inspectPidFile(claim);

        if (state.status === "live" || state.status === "unverified") {
            if (state.pid === owner) {
                return;
            }

            if (Date.now() > deadline) {
                throw new Error(`push ${state.pid} has held ${tip} for longer than ${waitMs / 60_000} min`);
            }

            if (!told) {
                console.error(`  waiting for push ${state.pid}, which checks its own pushed commit in ${tip}`);
                told = true;
            }

            await Bun.sleep(CLAIM_POLL_MS);
            continue;
        }

        if (state.status === "none") {
            emptySince ??= Date.now();

            if (Date.now() - emptySince < EMPTY_CLAIM_GRACE_MS) {
                await Bun.sleep(100);
                continue;
            }
        }

        clearPidFile(claim, { force: true });
        emptySince = null;
    }
}

/** Give the clone back, if `owner` holds it. */
export function releaseTip(tip: string, owner: number): void {
    const claim = claimPath(tip);

    if (readPidRecord(claim)?.pid === owner) {
        clearPidFile(claim, { force: true });
    }
}

function cloneTip(checkout: string, tip: string): void {
    // The clone holds only links and a checkout, so removing it never reaches a file outside it: rmSync does not
    // follow a link.
    rmSync(tip, { recursive: true, force: true });
    mustGit(
        ["-c", "core.hooksPath=/dev/null", "clone", "--shared", "--no-checkout", "--quiet", checkout, tip],
        checkout
    );
    mustGit(["config", "core.hooksPath", "/dev/null"], tip);
    mustGit(["config", "advice.detachedHead", "false"], tip);
}

/** True when `tip` is a repository of its own, so a git call there cannot reach the pushing checkout. */
function ownsItsGitFolder(tip: string): boolean {
    const gitDir = git(["rev-parse", "--absolute-git-dir"], tip);
    return gitDir.ok && existsSync(join(tip, ".git")) && realpathSync(gitDir.out) === realpathSync(join(tip, ".git"));
}

function checkOut(tip: string, sha: string): boolean {
    return (
        ownsItsGitFolder(tip) &&
        git(["checkout", "--detach", "--force", "--quiet", sha], tip).ok &&
        git(["clean", "-fdq"], tip).ok
    );
}

/** Each folder of the checkout that holds a `node_modules` next to a tracked `package.json`, the top as "". */
export function moduleFolders(checkout: string): string[] {
    const manifests = mustGit(["ls-files", "-z", "--", "*package.json"], checkout)
        .split("\0")
        .filter((file) => basename(file) === "package.json");
    const folders = [...new Set(manifests.map((file) => (dirname(file) === "." ? "" : dirname(file))))];

    return folders.filter((folder) => existsSync(join(checkout, folder, "node_modules"))).sort();
}

/**
 * Give the clone's `folder/node_modules` one link per package of the checkout's. A link that points into the
 * checkout outside every `node_modules` (a workspace package) points at the same path in the clone instead.
 * Returns the number of links.
 */
export function linkModules({ checkout, tip, folder }: { checkout: string; tip: string; folder: string }): number {
    const source = join(checkout, folder, "node_modules");
    const target = join(tip, folder, "node_modules");
    let links = 0;

    const link = (from: string, to: string) => {
        let destination = from;

        if (lstatSync(from).isSymbolicLink()) {
            const resolved = resolve(dirname(from), readlinkSync(from));

            if (isInside(resolved, checkout) && !relative(checkout, resolved).split(sep).includes("node_modules")) {
                destination = join(tip, relative(checkout, resolved));
            }
        }

        symlinkSync(destination, to);
        links++;
    };

    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });

    for (const name of readdirSync(source)) {
        const from = join(source, name);

        if (name.startsWith("@") && lstatSync(from).isDirectory()) {
            mkdirSync(join(target, name));

            for (const inner of readdirSync(from)) {
                link(join(from, inner), join(target, name, inner));
            }
        } else {
            link(from, join(target, name));
        }
    }

    return links;
}

/**
 * Check out `sha` in the clone, cleaned of what an earlier push left, with the checkout's packages linked in.
 * A clone that cannot check out the commit is made again once. Returns the clone's folder.
 */
export function prepareTip({ checkout, sha }: { checkout: string; sha: string }): { tip: string; fresh: boolean } {
    const commit = mustGit(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], checkout);
    const tip = tipFolder(checkout);
    let fresh = false;

    if (!existsSync(join(tip, ".git"))) {
        cloneTip(checkout, tip);
        fresh = true;
    }

    if (!checkOut(tip, commit)) {
        if (fresh) {
            throw new Error(`cannot check out ${commit} in ${tip}`);
        }

        cloneTip(checkout, tip);
        fresh = true;

        if (!checkOut(tip, commit)) {
            throw new Error(`cannot check out ${commit} in a new clone at ${tip}`);
        }
    }

    for (const folder of moduleFolders(checkout)) {
        if (existsSync(join(tip, folder))) {
            linkModules({ checkout, tip, folder });
        }
    }

    const head = mustGit(["rev-parse", "HEAD"], tip);
    const changed = mustGit(["status", "--porcelain", "--untracked-files=no"], tip);

    if (head !== commit || changed !== "") {
        throw new Error(
            `${tip} is not a clean checkout of ${commit} (HEAD ${head}${changed ? ", files changed" : ""})`
        );
    }

    return { tip, fresh };
}

function ownerArg(value: string | undefined): number {
    const owner = Number(value);

    if (!Number.isInteger(owner) || owner <= 0) {
        throw new Error(`the owner must be the hook's pid, got "${value ?? ""}"`);
    }

    return owner;
}

async function main(argv: string[]): Promise<number> {
    const [command, ...rest] = argv;
    const checkout = mustGit(["rev-parse", "--show-toplevel"], process.cwd());

    if (command === "prepare") {
        const [sha, owner] = rest;

        if (!sha) {
            throw new Error("prepare needs the pushed sha and the hook's pid");
        }

        const tip = tipFolder(checkout);
        await claimTip(tip, ownerArg(owner));
        const started = performance.now();
        const prepared = prepareTip({ checkout, sha });
        const seconds = ((performance.now() - started) / 1000).toFixed(1);
        console.error(
            `  checked out ${sha.slice(0, 10)} in ${prepared.fresh ? "a new" : "the kept"} clone in ${seconds} s`
        );
        console.log(prepared.tip);
        return 0;
    }

    if (command === "release") {
        releaseTip(tipFolder(checkout), ownerArg(rest[0]));
        return 0;
    }

    console.error("usage: bun scripts/ci/pushed-tip.ts prepare <sha> <owner pid> | release <owner pid>");
    return 2;
}

if (import.meta.main) {
    try {
        process.exitCode = await main(process.argv.slice(2));
    } catch (error) {
        console.error(`✖ pushed-tip: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    }
}
