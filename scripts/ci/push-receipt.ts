#!/usr/bin/env bun
/**
 * A pre-push pass, kept for a retry of the same push: GitHub closes an SSH connection that waited through a long hook,
 * the push fails after a green run, and everything ran again (2026-12-21).
 *
 *   bun scripts/ci/push-receipt.ts check <repo> <sha> <base>   exit 0 and the line that names the receipt, else exit 1
 *   bun scripts/ci/push-receipt.ts start <repo> <sha> <base> <checked folder>   prints what the run starts from
 *   bun scripts/ci/push-receipt.ts write <repo> <sha> <base> <checked folder> <what start printed> [run folder]
 *
 * The key covers the pushed commit, the range base, and everything outside it that decides the result: the hook and the
 * checking scripts as they are on disk, the biome, TypeScript and package files, the lockfile, the needle list's hash
 * and the compiler and Bun versions. The stages read the files of the checked folder (the checkout, or the clone of the
 * pushed commit), so `start` and `write` also compare the identity of every source file there: an edit during the run
 * moves it, also when the edit was taken back. Any doubt (an unreadable input, a key or a file that moved during the
 * run, a held stage) means no receipt, and no receipt means every stage runs.
 */
import { createHash } from "node:crypto";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { spawnWithDeadline } from "./spawn-deadline";

const { log, out } = logger.scoped("push-receipt");

export const RECEIPT_TTL_MS = 12 * 60 * 60_000;

/** What decides a result besides the pushed commit: the paths `git ls-files` is asked for. */
const DECIDING_PATHS = [
    ".githooks",
    "scripts",
    "package.json",
    "bun.lock",
    ":(glob)**/biome.json",
    ":(glob)**/biome.jsonc",
    ":(glob)**/tsconfig*.json",
];

export interface ReceiptInput {
    repo: string;
    sha: string;
    base: string;
    markersFile?: string;
}

function git(repo: string, args: string[]): string {
    const run = spawnWithDeadline(["git", "-C", repo, ...args]);

    if (run.exitCode !== 0) {
        throw new Error(`git ${args[0]} failed: ${run.stderr.toString().trim()}`);
    }

    return run.stdout.toString();
}

function markersPath(): string {
    return (
        env.getTrimmed("PLACEHOLDER_MARKERS_FILE") ?? genesisToolsDirIn(homedir(), "placeholder-check", "markers.txt")
    );
}

function compilerVersion(): string {
    const binary = Bun.which("tsc-rs");

    if (!binary) {
        return "checkout";
    }

    const run = spawnWithDeadline([binary, "--version"]);

    if (run.exitCode !== 0) {
        throw new Error("tsc-rs --version failed");
    }

    return run.stdout.toString().trim();
}

export function receiptKey({ repo, sha, base, markersFile = markersPath() }: ReceiptInput): string {
    const hash = createHash("sha256");
    const add = (name: string, value: string | Buffer): void => {
        hash.update(`${name}\0${value.length}\0`);
        hash.update(value);
    };

    add("sha", sha);
    add("base", base);
    add("bun", Bun.version);
    add("tsc", compilerVersion());
    add(
        "markers",
        existsSync(markersFile) ? createHash("sha256").update(readFileSync(markersFile)).digest("hex") : "absent"
    );

    const listed = git(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...DECIDING_PATHS]);

    for (const file of listed.split("\0").filter(Boolean).sort()) {
        const path = join(repo, file);
        add(file, existsSync(path) && statSync(path).isFile() ? readFileSync(path) : "gone");
    }

    return hash.digest("hex");
}

/** True when `folder` holds exactly the commit, apart from untracked files that no stage reads. */
function holdsCommit(folder: string, sha: string): boolean {
    const diff = spawnWithDeadline(["git", "-C", folder, "diff", "--quiet", sha, "--"]);

    if (diff.exitCode !== 0) {
        return false;
    }

    // The same endings as `checkout_differs` in .githooks/pre-push.
    return !git(folder, ["ls-files", "-z", "--others", "--exclude-standard"])
        .split("\0")
        .some((file) => /\.([cm]?[jt]sx?|jsonc?|css|sh)$/.test(file));
}

/**
 * The identity of every file the stages can read in `folder`: any write moves a file's change time. The folders count
 * too, because a file that came and went during the run is in no list, but it moved the change time of its folder. The root
 * does not: the stages themselves write beside it.
 */
function filesState(folder: string): string {
    const hash = createHash("sha256");

    const files = git(folder, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .split("\0")
        .filter(Boolean);

    for (const file of [...files, ...new Set(files.map((name) => dirname(name)).filter((name) => name !== "."))]) {
        const status = file ? lstatSync(join(folder, file), { bigint: true, throwIfNoEntry: false }) : undefined;
        hash.update(
            `${file}\0${status ? `${status.ino}:${status.size}:${status.mtimeNs}:${status.ctimeNs}` : "gone"}\0`
        );
    }

    return hash.digest("hex");
}

/**
 * What a run starts from: the receipt key and the state of the files its stages read. Null when the folder does not
 * hold the pushed commit. The state is read first, so an edit between the two reads shows at the end of the run.
 */
export function startOf(input: ReceiptInput & { checked: string }): string | null {
    const state = filesState(input.checked);
    return holdsCommit(input.checked, input.sha) ? `${receiptKey(input)}:${state}` : null;
}

/** One folder for every worktree of the repository: the key already covers what differs between them. */
function receiptDir(repo: string): string {
    return join(git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim(), "genesis-push-receipts");
}

export function findReceipt(input: ReceiptInput, now = Date.now()): string | null {
    const path = join(receiptDir(input.repo), `${receiptKey(input)}.json`);

    if (!existsSync(path)) {
        return null;
    }

    const saved: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
    const passedAt =
        typeof saved === "object" && saved !== null && "passedAt" in saved && typeof saved.passedAt === "string"
            ? Date.parse(saved.passedAt)
            : Number.NaN;

    return now - passedAt >= 0 && now - passedAt < RECEIPT_TTL_MS ? path : null;
}

/** True when the run's plan held a stage: that run did not check everything. An unreadable plan counts as held. */
function heldSomething(runDir: string): boolean {
    const path = join(runDir, "plan.json");

    if (!existsSync(path)) {
        return false;
    }

    try {
        const plan = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }) as {
            verdicts: Record<string, { run: boolean }>;
        };
        return Object.values(plan.verdicts).some((verdict) => !verdict.run);
    } catch (err) {
        log.debug({ err, path }, "push receipt: the run's plan is unreadable");
        return true;
    }
}

/** Writes the receipt of a run in which every stage passed; null when there is a reason to doubt it. */
export function writeReceipt(
    input: ReceiptInput & { checked: string; startedFrom: string; runDir?: string }
): string | null {
    if (startOf(input) !== input.startedFrom || (input.runDir && heldSomething(input.runDir))) {
        return null;
    }

    const [key] = input.startedFrom.split(":");

    const dir = receiptDir(input.repo);
    mkdirSync(dir, { recursive: true });

    for (const name of readdirSync(dir)) {
        const old = join(dir, name);

        try {
            if (Date.now() - statSync(old).mtimeMs >= RECEIPT_TTL_MS) {
                unlinkSync(old);
            }
        } catch (err) {
            log.debug({ err, old }, "push receipt: an old receipt went away first");
        }
    }

    const path = join(dir, `${key}.json`);
    const draft = `${path}.${process.pid}`;
    writeFileSync(
        draft,
        SafeJSON.stringify({ sha: input.sha, base: input.base, passedAt: new Date().toISOString() }, { strict: true }),
        { mode: 0o600 }
    );
    renameSync(draft, path);
    return path;
}

function main(argv: string[]): number {
    const [command, repo, sha, base = "", checked, startedFrom = "", runDir] = argv;

    if (!repo || !sha) {
        out.printlnErr(
            "usage: push-receipt.ts check|start|write <repo> <sha> <base> [checked folder] [what start printed] [run folder]"
        );
        return 2;
    }

    const input = { repo, sha, base };

    if (command === "start" && checked) {
        const started = startOf({ ...input, checked });

        if (!started) {
            return 1;
        }

        out.println(started);
        return 0;
    }

    if (command === "check") {
        const found = findReceipt(input);

        if (!found) {
            return 1;
        }

        out.println(
            `✔ ${sha.slice(0, 10)} already passed every stage with these checks: ${found} (delete it to run them again)`
        );
        return 0;
    }

    if (command === "write" && checked && startedFrom) {
        return writeReceipt({ ...input, checked, startedFrom, runDir: runDir || undefined }) ? 0 : 1;
    }

    return 2;
}

if (import.meta.main) {
    try {
        process.exit(main(process.argv.slice(2)));
    } catch (err) {
        log.debug({ err }, "push receipt: unusable, every stage runs");
        process.exit(1);
    }
}
