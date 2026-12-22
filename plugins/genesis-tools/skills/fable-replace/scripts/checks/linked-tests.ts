/**
 * fable-replace — THE TESTS THAT A RUN CAN BREAK.
 *
 * Linked are: the test files that import a written file directly, the `<name>.test.*` and `<name>.spec.*` beside
 * it, and the written test files themselves. They run through the `test` script of the nearest package.json. When no
 * verdict exists (no script, no linked test, a timeout, no test ran) the answer says `unknown`, never passed.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { lastBunSummary, OTHER_RUNNER_SUMMARY } from "../internal";
import { displayPath, listProjectFiles, toPosix } from "../move-imports-shared";
import { createResolver, maskNonCode, parseImports, type Resolver } from "../move-imports-ts";
import { foldersUpward, type GroupRun, realPath, runInGroup } from "./type-errors";
import type { AfterWriteInput, TestCheckResult } from "./types";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_FILES = 20;
const TAIL_LINES = 15;
const DETAIL_LINES = 15;
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
/** `import "x"`, `import("x")` and `require("x")`; the statements with `from` come from parseImports. */
const BARE_IMPORT_RE = /\b(?:import\s*\(?|require\s*\()\s*(["'])([^"'\n]+)\1/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips the colour codes a runner may print
const ANSI_RE = /\u001b\[[0-9;]*m/g;
const LOCKFILES: [string, string][] = [
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
];

const specifiersOf = (text: string): string[] => {
    const masked = maskNonCode(text);
    const specifiers = parseImports(text, masked).map((statement) => statement.specifier);
    for (const match of text.matchAll(BARE_IMPORT_RE)) {
        // The keyword is still there in the masked text only when it is code, not a comment or a string.
        if (masked[match.index] === text[match.index]) {
            specifiers.push(match[2]);
        }
    }

    return specifiers;
};

const importsAny = ({ file, targets, resolver }: { file: string; targets: Set<string>; resolver: Resolver }) => {
    const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    return specifiersOf(text).some((specifier) => {
        const resolved = resolver.resolve(file, specifier);
        return resolved !== null && targets.has(realPath(resolved.abs));
    });
};

/** The test files that import a written file directly or carry its name, and the written test files. */
const linkedTests = ({ cwd, written }: { cwd: string; written: string[] }): string[] => {
    const found = new Map<string, string>();
    const add = (file: string): void => {
        found.set(realPath(file), file);
    };
    const roots = new Set<string>();
    for (const file of written) {
        const dir = path.dirname(file);
        const folders = foldersUpward(dir);
        const top = folders[folders.length - 1];
        // Outside git the search stays inside the package: a walk from the top would read the whole disk.
        const root = fs.existsSync(path.join(top, ".git"))
            ? top
            : folders.find((folder) => fs.existsSync(path.join(folder, "package.json")));
        roots.add(root ?? cwd);
        if (TEST_FILE_RE.test(file) && fs.existsSync(file)) {
            add(file);
        }

        if (fs.existsSync(dir)) {
            const name = path.basename(file, path.extname(file));
            for (const entry of fs.readdirSync(dir)) {
                if (TEST_FILE_RE.test(entry) && entry.replace(TEST_FILE_RE, "") === name) {
                    add(path.join(dir, entry));
                }
            }
        }
    }

    // A deleted file must still resolve, so its importers are found.
    const resolver = createResolver(new Set(written.filter((file) => !fs.existsSync(file))));
    const targets = new Set(written.map(realPath));
    for (const root of roots) {
        for (const file of listProjectFiles(root)) {
            if (TEST_FILE_RE.test(file) && fs.existsSync(file) && importsAny({ file, targets, resolver })) {
                add(file);
            }
        }
    }

    return [...found.values()].sort();
};

interface Manifest {
    dir: string;
    test?: string;
    packageManager?: string;
}

const readManifest = (dir: string): Manifest | null => {
    const file = path.join(dir, "package.json");
    if (!fs.existsSync(file)) {
        return null;
    }

    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    const manifest: Manifest = { dir };
    if (typeof value !== "object" || value === null) {
        return manifest;
    }

    if ("scripts" in value && typeof value.scripts === "object" && value.scripts !== null) {
        if ("test" in value.scripts && typeof value.scripts.test === "string") {
            manifest.test = value.scripts.test;
        }
    }

    if ("packageManager" in value && typeof value.packageManager === "string") {
        manifest.packageManager = value.packageManager;
    }

    return manifest;
};

/** From the `packageManager` field or the lockfile, of the package or a folder above it (a workspace). */
const packageManagerOf = (dir: string): string | null => {
    for (const folder of foldersUpward(dir)) {
        const declared = readManifest(folder)?.packageManager?.split("@")[0];
        if (declared) {
            return declared;
        }

        const lock = LOCKFILES.find(([name]) => fs.existsSync(path.join(folder, name)));
        if (lock) {
            return lock[1];
        }
    }

    return null;
};

interface Counts {
    passed: number;
    failed: number;
    /** Test files that ran, when the runner says it. */
    files?: number;
}

type Failure = TestCheckResult["failed"][number];

const sum = (lines: string[], pattern: RegExp): number | undefined => {
    const found = lines.map((line) => pattern.exec(line)?.[1]).filter((value) => value !== undefined);
    return found.length === 0 ? undefined : found.reduce((total, value) => total + Number(value), 0);
};

/** The counts of Bun, Vitest or Jest; null when none of the three can be read. */
const readCounts = (lines: string[]): Counts | null => {
    const own = lastBunSummary(lines);
    const summaries = own === null ? lines.filter((line) => OTHER_RUNNER_SUMMARY.test(line)) : [];
    if (summaries.length === 0) {
        const scope = own ?? lines;
        const passed = sum(scope, /^\s*(\d+) pass$/);
        if (passed === undefined) {
            return null;
        }

        return {
            passed,
            failed: (sum(scope, /^\s*(\d+) fail$/) ?? 0) + (sum(scope, /^\s*(\d+) errors?$/) ?? 0),
            files: sum(scope, /^Ran \d+ tests? across (\d+) files?\./),
        };
    }

    return {
        passed: sum(summaries, /(\d+) passed/) ?? 0,
        failed: sum(summaries, /(\d+) failed/) ?? 0,
        files: sum(lines, /^Test Suites:.*?(\d+) total$/) ?? sum(lines, /^\s*Test Files\s{2,}.*\((\d+)\)$/),
    };
};

const isNoise = (line: string): boolean => line.trim() === "" || /^\s*(\d+ \||\^|at )/.test(line);

const detailOf = (block: string[]): string =>
    block
        .filter((line) => !isNoise(line))
        .slice(0, DETAIL_LINES)
        .join("\n");

/** Bun prints what went wrong BEFORE the `(fail)` line; Vitest and Jest print it after the name. */
const readFailures = (lines: string[]): Failure[] => {
    const failures: Failure[] = [];
    let block: string[] = [];
    let open: { name: string; block: string[] } | undefined;
    const close = (): void => {
        if (open !== undefined) {
            failures.push({ name: open.name, detail: detailOf(open.block) });
            open = undefined;
        }
    };

    for (const line of lines) {
        // Bun repeats every failed name under this heading.
        if (/^\d+ tests? failed:$/.test(line)) {
            break;
        }

        const bun = /^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/.exec(line);
        const after = /^\s*● (?!Console)(.*)$/.exec(line) ?? /^\s*FAIL\s+(.* > .*)$/.exec(line);
        if (bun) {
            failures.push({ name: bun[1], detail: detailOf(block) });
            block = [];
        } else if (after) {
            close();
            open = { name: after[1].trim(), block: [] };
        } else if (/^\((pass|skip|todo)\)|\.(test|spec)\.[cm]?[jt]sx?:$/.test(line)) {
            block = [];
        } else if (/^\s*(⎯{3,}|Test Suites:|Test Files\s|Tests:?\s)/.test(line)) {
            close();
        } else {
            block.push(line);
            open?.block.push(line);
        }
    }

    close();
    return failures;
};

interface PackageRun {
    ran?: string;
    passed?: number;
    failed: Failure[];
    unknown?: string;
}

const readRun = ({ run, files, timeoutMs }: { run: GroupRun; files: number; timeoutMs: number }): PackageRun => {
    const none = (unknown: string): PackageRun => ({ failed: [], unknown });
    const lines = run.output.replace(ANSI_RE, "").trimEnd().split(/\r?\n/);
    const tail = lines.slice(-TAIL_LINES).join("\n");
    if (run.timedOut) {
        return none(`the tests timed out after ${Math.round(timeoutMs / 1000)} s`);
    }

    if (run.error !== undefined) {
        return none(`the test command did not start: ${run.error}`);
    }

    if (run.exitCode === null) {
        return none(`the tests were killed by ${run.signal}`);
    }

    // The shell's codes for a program that it cannot find or cannot execute.
    if (run.exitCode === 126 || run.exitCode === 127) {
        return none(`the test script could not run (exit ${run.exitCode}): ${tail}`);
    }

    // A shell or a runner gives 128 + n for a child that signal n ended (139: a crash): no test gave that verdict.
    if (run.exitCode > 128) {
        return none(`the tests were ended by signal ${run.exitCode - 128}: ${tail}`);
    }

    if (run.truncated) {
        return none("the output of the tests was too long to read");
    }

    const counts = readCounts(lines);
    // A green run with no failure in its own summary: a "(fail)" line is then output of a command a test started.
    const failed = run.exitCode === 0 && counts?.failed === 0 ? [] : readFailures(lines);
    if ((run.exitCode !== 0 || (counts?.failed ?? 0) > 0) && failed.length === 0) {
        failed.push({ name: `the test command failed (exit ${run.exitCode})`, detail: tail });
    }

    if (run.exitCode === 0 && failed.length === 0) {
        if (
            (counts !== null && counts.passed + counts.failed === 0) ||
            /^No tests? (files )?found/im.test(run.output)
        ) {
            return none(`no test ran: ${tail}`);
        }

        // Exit 0 alone proves nothing: a test script of `true` ends that way too.
        if (counts === null) {
            return none(`no test summary of Bun, Vitest or Jest, so no verdict: ${tail}`);
        }

        if (counts.files !== undefined && counts.files < files) {
            return none(`only ${counts.files} of ${files} linked test files ran; the test script leaves some out`);
        }
    }

    return { passed: counts?.passed, failed };
};

const runPackage = async ({
    manifest,
    files,
    timeoutMs,
    cwd,
}: {
    manifest: Manifest;
    files: string[];
    timeoutMs: number;
    cwd: string;
}): Promise<PackageRun> => {
    const where = displayPath(cwd, path.join(manifest.dir, "package.json"));
    if (manifest.test === undefined) {
        return { failed: [], unknown: `no test script in ${where}` };
    }

    const manager = packageManagerOf(manifest.dir);
    if (manager === null) {
        return { failed: [], unknown: `no packageManager field and no lockfile for ${where}` };
    }

    const program = Bun.which(manager, { PATH: process.env.PATH ?? "" });
    if (program === null) {
        return { failed: [], unknown: `${manager} is not on PATH` };
    }

    // Jest reads an argument as a pattern and Vitest as a part of a path; Bun needs "./" to read it as a file.
    const prefix = /\b(jest|vitest)\b/.test(manifest.test) ? "" : "./";
    const targets = files.map((file) => prefix + toPosix(path.relative(manifest.dir, file)));
    // npm takes an argument for the script only after "--".
    const args = ["run", "test", ...(manager === "npm" ? ["--"] : []), ...targets];
    const run = await runInGroup({
        command: program,
        args,
        cwd: manifest.dir,
        timeoutMs,
        env: { CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
    });

    return { ran: [manager, ...args].join(" "), ...readRun({ run, files: files.length, timeoutMs }) };
};

export const runLinkedTests = async ({
    cwd,
    written,
    timeoutMs = DEFAULT_TIMEOUT_MS,
}: AfterWriteInput): Promise<TestCheckResult> => {
    const found = linkedTests({ cwd, written });
    const shown = found.map((file) => displayPath(realPath(cwd), realPath(file)));
    const none = (unknown: string): TestCheckResult => ({ files: shown, failed: [], unknown });
    if (found.length === 0) {
        return none("no linked test file");
    }

    if (found.length > MAX_FILES) {
        return none(`${found.length} linked test files are more than ${MAX_FILES}, so none ran`);
    }

    const packages = new Map<string, { manifest: Manifest; files: string[] }>();
    const unknown: string[] = [];
    for (const file of found) {
        let manifest: Manifest | null = null;
        try {
            for (const folder of foldersUpward(path.dirname(file))) {
                manifest = readManifest(folder);
                if (manifest !== null) {
                    break;
                }
            }
        } catch (err) {
            unknown.push(`a package.json above ${displayPath(cwd, file)} could not be read: ${String(err)}`);
            continue;
        }

        if (manifest === null) {
            unknown.push(`no package.json above ${displayPath(cwd, file)}`);
            continue;
        }

        const entry = packages.get(manifest.dir) ?? { manifest, files: [] };
        entry.files.push(file);
        packages.set(manifest.dir, entry);
    }

    const result: TestCheckResult = { files: shown, failed: [] };
    const ran: string[] = [];
    const counts: (number | undefined)[] = [];
    const deadline = Date.now() + timeoutMs;
    for (const { manifest, files } of packages.values()) {
        const left = deadline - Date.now();
        if (left <= 0) {
            unknown.push("the tests timed out before every package ran");
            break;
        }

        const run = await runPackage({ manifest, files, timeoutMs: left, cwd });
        if (run.ran !== undefined) {
            ran.push(run.ran);
        }

        result.failed.push(...run.failed);
        if (run.unknown === undefined) {
            counts.push(run.passed);
        } else {
            unknown.push(run.unknown);
        }
    }

    if (ran.length > 0) {
        result.ran = ran.join(", ");
    }

    // A count is said only when every run that gave a verdict also gave one.
    const counted = counts.filter((count) => count !== undefined);
    if (counted.length > 0 && counted.length === counts.length) {
        result.passed = counted.reduce((total, count) => total + count, 0);
    }

    if (unknown.length > 0) {
        result.unknown = [...new Set(unknown)].join("; ");
    }

    return result;
};
