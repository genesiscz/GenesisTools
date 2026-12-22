/**
 * fable-replace: format the files of one run with the project's own Biome, content to content through
 * stdin, before the write. Only a file that was already clean (the formatter returned it unchanged),
 * or a new one, is formatted, so the diff never holds lines the caller did not touch.
 *
 * Stdin respects `files.includes` and the VCS ignore file only for a path that exists on disk: such an
 * ignored path comes back unchanged.
 * A file type Biome cannot read comes back EMPTY with exit 0, so empty output is never taken as content.
 */

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { asString, parseJsonc, toPosix } from "../move-imports-shared";
import type { CheckInput, CheckNote, PlannedFile, PrewriteResult } from "./types";

const MAX_FILES = 16;
const PARALLEL = 8;
const TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 32 * 1024 * 1024;
const HANDLED = /\.(?:[cm]?[jt]s|[jt]sx|jsonc?|css|graphql|gql)$/i;
const BOM = "\uFEFF";

interface Biome {
    /** The folder of the config: the cwd of every run. */
    dir: string;
    binary: string;
    config: Config;
}

interface Config {
    /** Set when the file does not parse; Biome would then format with its defaults and exit 0. */
    broken?: string;
    /** `files.includes` and `formatter.includes`, as written. */
    includes: string[][];
    useGitIgnore: boolean;
}

const record = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};

const readConfig = (dir: string): Config => {
    const name = fs.existsSync(path.join(dir, "biome.json")) ? "biome.json" : "biome.jsonc";
    try {
        const config = record(parseJsonc(fs.readFileSync(path.join(dir, name), "utf8")));
        const vcs = record(config.vcs);
        const includes = [config.files, config.formatter].flatMap((section) => {
            const list = record(section).includes;
            return Array.isArray(list) ? [list.flatMap((entry) => asString(entry) ?? [])] : [];
        });
        return { includes, useGitIgnore: vcs.enabled === true && vcs.useIgnoreFile === true };
    } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        return { broken: `${name} does not parse: ${why.slice(0, 120)}`, includes: [], useGitIgnore: false };
    }
};

/**
 * Whether Biome would leave `abs` alone. Biome answers this itself only for a path that exists on disk
 * (it formats an ignored path that does not), so a new or renamed file is judged here. Patterns that a
 * config takes over through `extends` are not seen.
 */
const ignoredNewPath = (biome: Biome, abs: string): boolean => {
    const relative = toPosix(path.relative(biome.dir, abs));
    const parts = relative.split("/");
    const paths = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
    for (const patterns of biome.config.includes) {
        let included = false;
        for (const pattern of patterns) {
            const negated = pattern.startsWith("!");
            const glob = new Bun.Glob(pattern.replace(/^!+/, "").replace(/\/$/, ""));
            if (paths.some((candidate) => glob.match(candidate))) {
                included = !negated;
            }
        }

        if (!included) {
            return true;
        }
    }

    // Exit 1 is "not ignored", 128 "no repository": only 0 says ignored.
    return (
        biome.config.useGitIgnore &&
        spawnSync("git", ["check-ignore", "-q", "--", relative], { cwd: biome.dir, timeout: 5000 }).status === 0
    );
};

/** `from` and every folder above it, ending at the git root when `stopAtGit`. */
const ancestors = (from: string, stopAtGit: boolean): string[] => {
    const dirs: string[] = [];
    for (let dir = from; ; dir = path.dirname(dir)) {
        dirs.push(dir);
        if ((stopAtGit && fs.existsSync(path.join(dir, ".git"))) || path.dirname(dir) === dir) {
            return dirs;
        }
    }
};

const binaryIn = (dir: string): string | null => {
    const name = process.platform === "win32" ? "biome.exe" : "biome";
    const base = `cli-${process.platform}-${process.arch}`;
    for (const cli of [base, `${base}-musl`]) {
        const direct = path.join(dir, "node_modules", "@biomejs", cli, name);
        if (fs.existsSync(direct)) {
            return direct;
        }
    }

    // pnpm and other isolated layouts keep the platform package beside `@biomejs/biome` only.
    const main = path.join(dir, "node_modules", "@biomejs", "biome", "package.json");
    if (!fs.existsSync(main)) {
        return null;
    }

    try {
        return createRequire(fs.realpathSync(main)).resolve(`@biomejs/${base}/${name}`);
    } catch {
        return null;
    }
};

const biomeFor = (abs: string, cache: Map<string, Biome | null>): Biome | null => {
    const start = path.dirname(abs);
    let found = cache.get(start);
    if (found === undefined) {
        const dir = ancestors(start, true).find((candidate) =>
            ["biome.json", "biome.jsonc"].some((name) => fs.existsSync(path.join(candidate, name)))
        );
        const binary =
            dir === undefined
                ? null
                : (ancestors(dir, false)
                      .map(binaryIn)
                      .find((candidate) => candidate !== null) ?? null);
        found = dir === undefined || binary === null ? null : { dir, binary, config: readConfig(dir) };
        cache.set(start, found);
    }

    return found;
};

type Formatted = { text: string } | { skipped: true } | { failed: string };

/** One Biome run on `input` (LF, no BOM). The process group dies at the deadline. */
const runBiome = (biome: Biome, abs: string, input: string, timeoutMs: number): Promise<Formatted> => {
    return new Promise((resolve) => {
        const grouped = process.platform !== "win32";
        const relative = toPosix(path.relative(biome.dir, abs));
        const child = spawn(biome.binary, ["check", "--write", `--stdin-file-path=${relative}`], {
            cwd: biome.dir,
            detached: grouped,
            stdio: "pipe",
        });
        const out: Buffer[] = [];
        let size = 0;
        let errors = "";
        let settled = false;
        const kill = (): void => {
            try {
                if (grouped && child.pid !== undefined) {
                    // pid-verified: negative pid = the process group of the child spawned above
                    process.kill(-child.pid, "SIGKILL");
                } else {
                    child.kill("SIGKILL");
                }
            } catch {
                // Already gone.
            }
        };
        const finish = (result: Formatted): void => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(result);
            }
        };
        const timer = setTimeout(() => {
            kill();
            finish({ failed: `Biome did not finish in ${timeoutMs} ms` });
        }, timeoutMs);

        child.stdout.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_OUTPUT) {
                kill();
                finish({ failed: "Biome printed more than 32 MB" });
                return;
            }

            out.push(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => {
            errors = (errors + chunk.toString()).slice(0, 4000);
        });
        child.on("error", (error) => finish({ failed: `Biome did not start: ${error.message}` }));
        child.on("close", (code, signal) => {
            const text = Buffer.concat(out).toString("utf8");
            const complaint =
                errors
                    .split("\n")
                    .map((line) => line.trim())
                    .find((line) => line.startsWith("×")) ?? errors.trim().split("\n")[0];
            if (code !== 0) {
                finish({ failed: `Biome exited with ${code ?? signal}: ${complaint.slice(0, 160)}` });
            } else if (text === "" && errors.includes("missingHandler")) {
                finish({ skipped: true });
            } else if (text === "") {
                finish({ failed: "Biome printed nothing" });
            } else {
                finish({ text });
            }
        });
        // A Biome that exits without reading its input must not crash the run with EPIPE.
        child.stdin.on("error", () => {});
        child.stdin.end(input);
    });
};

/**
 * `content` as Biome would write it, with the BOM, the CRLF line ends and a missing final newline of
 * `content` kept. A file with mixed line ends is sent as it is, so it never counts as clean.
 */
const formatText = async (biome: Biome, abs: string, content: string, timeoutMs: number): Promise<Formatted> => {
    const bom = content.startsWith(BOM) ? BOM : "";
    const body = content.slice(bom.length);
    const crlf = body.includes("\r\n") && !/(^|[^\r])\n/.test(body);
    const input = crlf ? body.replaceAll("\r\n", "\n") : body;
    if (input.trim() === "") {
        return { text: content };
    }

    const result = await runBiome(biome, abs, input, timeoutMs);
    if (!("text" in result)) {
        return result;
    }

    let text = result.text.startsWith(BOM) ? result.text.slice(1) : result.text;
    text = text.replaceAll("\r\n", "\n");
    if (!input.endsWith("\n")) {
        text = text.replace(/\n$/, "");
    }

    return { text: bom + (crlf ? text.replaceAll("\n", "\r\n") : text) };
};

interface Outcome {
    content?: string;
    change?: CheckNote;
    warning?: CheckNote;
}

const formatOne = async (file: PlannedFile, biome: Biome, limit: () => number): Promise<Outcome> => {
    const notFormatted = (why: string): Outcome => ({
        warning: { file: file.file, text: `not formatted: ${why}` },
    });
    if (biome.config.broken !== undefined) {
        return notFormatted(biome.config.broken);
    }

    let clean = true;
    if (file.before !== null) {
        const before = await formatText(biome, file.abs, file.before, limit());
        if ("skipped" in before) {
            return {};
        }

        if ("failed" in before) {
            return notFormatted(before.failed);
        }

        clean = before.text === file.before;
    }

    const after = await formatText(biome, file.abs, file.after, limit());
    if ("skipped" in after) {
        return {};
    }

    if ("failed" in after) {
        return notFormatted(after.failed);
    }

    if (after.text === file.after) {
        return {};
    }

    if (!clean) {
        return notFormatted("it was not clean Biome output before this run");
    }

    return { content: after.text, change: { file: file.file, text: "formatted with Biome" } };
};

export const formatFiles = async (
    input: CheckInput,
    { timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<PrewriteResult> => {
    const result: PrewriteResult = { contents: new Map(), changes: [], warnings: [] };
    const cache = new Map<string, Biome | null>();
    const jobs = input.files.flatMap((file) => {
        if (file.after === file.before || !HANDLED.test(file.abs)) {
            return [];
        }

        const biome = biomeFor(file.abs, cache);
        if (biome === null || (!fs.existsSync(file.abs) && ignoredNewPath(biome, file.abs))) {
            return [];
        }

        return [{ file, biome }];
    });

    if (jobs.length > MAX_FILES) {
        const names = jobs.map((job) => toPosix(path.relative(input.cwd, job.file.abs)));
        result.warnings.push({
            file: jobs[0].file.file,
            text:
                `not formatted: ${jobs.length} files, more than ${MAX_FILES}. ` +
                `Run: biome check --write ${names.map((name) => `'${name.replaceAll("'", "'\\''")}'`).join(" ")}`,
        });
        return result;
    }

    const outcomes: Outcome[] = [];
    let next = 0;
    const { deadline = Number.POSITIVE_INFINITY } = input;
    const late = (): boolean => Date.now() >= deadline;
    // At least 1 ms: a timer of 0 or less would be no limit for some callers.
    const limit = (): number => Math.max(1, Math.min(timeoutMs, deadline - Date.now()));
    const unknown = (file: PlannedFile): Outcome => ({
        warning: {
            file: file.file,
            text: "format unknown: the time limit of the run ran out, so it is written as you gave it",
        },
    });
    const worker = async (): Promise<void> => {
        while (next < jobs.length) {
            const index = next++;
            const { file, biome } = jobs[index];
            if (late()) {
                outcomes[index] = unknown(file);
                continue;
            }

            const outcome = await formatOne(file, biome, limit);
            outcomes[index] = outcome.warning !== undefined && late() ? unknown(file) : outcome;
        }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, jobs.length) }, worker));

    for (const [index, { content, change, warning }] of outcomes.entries()) {
        if (content !== undefined) {
            result.contents.set(jobs[index].file.abs, content);
        }

        if (change !== undefined) {
            result.changes.push(change);
        }

        if (warning !== undefined) {
            result.warnings.push(warning);
        }
    }

    return result;
};
