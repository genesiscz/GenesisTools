/** What every task of the evaluation needs: an invented git repository, its programs, and the comparisons of a judge. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";

export interface EvalTask {
    id: string;
    prompt: string;
    setup(dir: string): void;
    /** What is wrong in the result; empty when it is right. The type check and the tests run for every task. */
    faults(dir: string): string[];
    /** Writes the right result, which shows that the judge can pass. */
    solve(dir: string): void;
    /** Writes the usual wrong result, which the judge has to refuse. */
    spoil?(dir: string): void;
    /** Settings of the headless session, such as a hook that plays a second agent. */
    settings?(dir: string): object;
    /** Why the task cannot be judged on this machine; null when it can. */
    unavailable?(): string | null;
}

export type Files = Record<string, string>;

export const CHECK = "Then check your work with: tsc-rs --noEmit -p tsconfig.json && bun src/check.ts";

/** The environment without the variables that would point git at an outer repository (a run inside a hook). */
const ownRepository = (): NodeJS.ProcessEnv =>
    Object.fromEntries(
        Object.entries(env.testing.snapshot()).filter(
            ([key]) => !["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"].includes(key)
        )
    );

export const git = (dir: string, ...args: string[]): number =>
    spawnSync("git", ["-c", "user.name=Alice", "-c", "user.email=alice@example.com", ...args], {
        cwd: dir,
        env: ownRepository(),
    }).status ?? 1;

export const gitOutput = (dir: string, ...args: string[]): string =>
    spawnSync("git", args, { cwd: dir, encoding: "utf8", env: ownRepository() }).stdout;

export const put = (dir: string, files: Files): void => {
    for (const [file, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), content);
    }
};

export const commit = (dir: string, files: Files, title: string): void => {
    put(dir, files);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", title);
};

export const read = (dir: string, file: string): string => {
    const path = join(dir, file);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
};

/** What the program printed; null when it did not end with exit 0. */
export const output = (dir: string, args: string[], timeoutMs = 60_000): string | null => {
    // A program that an agent left in a loop is a failed one; without a limit the whole evaluation would wait for it.
    const run = spawnSync("bun", args, { cwd: dir, encoding: "utf8", timeout: timeoutMs });
    return run.status === 0 ? run.stdout : null;
};

/** The output of the program as it stands, kept for the judge. A program that fails at setup proves nothing later. */
export const recordOutput = (dir: string): void => {
    const printed = output(dir, ["src/check.ts"]);
    if (printed === null) {
        throw new Error(`src/check.ts of the new repository does not run: ${dir}`);
    }

    writeFileSync(join(dir, ".git", "eval-hash"), printed);
};

/** For a task that changes what the program prints: record what the right files print, then put the old ones back. */
export const recordExpected = (dir: string, expected: Files): void => {
    const before = Object.fromEntries(Object.keys(expected).map((file) => [file, read(dir, file)]));
    put(dir, expected);
    recordOutput(dir);
    put(dir, before);
};

export const outputChanged = (dir: string): boolean => output(dir, ["src/check.ts"]) !== read(dir, ".git/eval-hash");

export const outputFaults = (dir: string): string[] =>
    outputChanged(dir) ? ["the program fails, or it does not print what it has to"] : [];

const TSCONFIG = `{
    "compilerOptions": {
        "strict": true,
        "noEmit": true,
        "noUnusedLocals": true,
        "target": "ESNext",
        "module": "ESNext",
        "moduleResolution": "bundler"
    },
    "include": ["src"]
}
`;

/** What the programs use of the runtime, so the repository type-checks without an install. */
const AMBIENT = `declare const Bun: { hash(text: string): bigint };
declare module "node:path" {
    export function basename(path: string): string;
}
`;

export const start = (dir: string, files: Files): void => {
    git(dir, "init", "-q", "-b", "main");
    commit(
        dir,
        {
            "tsconfig.json": TSCONFIG,
            "package.json": '{ "name": "shop", "type": "module" }\n',
            "src/env.d.ts": AMBIENT,
            ...files,
        },
        "start"
    );
};

/** Damage beside the target: every file that differs from the first commit and that the task does not name. */
export const stray = (dir: string, allowed: readonly string[]): string[] => {
    const first = gitOutput(dir, "rev-list", "--max-parents=0", "HEAD").trim();
    const changed = [
        ...gitOutput(dir, "diff", "--name-only", "--no-renames", first).split("\n"),
        ...gitOutput(dir, "ls-files", "--others", "--exclude-standard").split("\n"),
    ];
    return [...new Set(changed)]
        .filter((file) => file !== "" && !allowed.includes(file))
        .map((file) => `${file} changed, and the task does not touch it`);
};

/** A plain string edit of a reference solution; it throws when the text it expects is not there once. */
export const change = (dir: string, file: string, find: string, replacement: string): void => {
    const parts = read(dir, file).split(find);
    if (parts.length !== 2) {
        throw new Error(`${file}: found ${parts.length - 1} times, not once: ${find}`);
    }

    put(dir, { [file]: parts.join(replacement) });
};

/** For code that a formatter may lay out either way. */
export const tight = (text: string): string => text.replace(/\s+/g, "").replace(/,(?=[)\]}])/g, "");

/** For text where a blank line more or less is no fault. */
export const noBlank = (text: string): string =>
    text
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line !== "")
        .join("\n");

/** An import statement in either quote, with or without its semicolon. The clause holds no quote, so one cannot run into the next. */
export const withoutImports = (text: string): string =>
    text.replace(/^import\s[^;"']*?from\s+(["'])[^"'\n]+\1;?\n/gm, "");

export const importsOf = (text: string, module: string): string[] =>
    [...text.matchAll(/^import\s[^;"']*?from\s+(["'])([^"'\n]+)\1;?/gm)]
        .filter((match) => match[2] === module)
        .map((match) => match[0]);

export const differing = (dir: string, expected: Files, shape: (text: string) => string): string[] =>
    Object.entries(expected)
        .filter(([file, content]) => shape(read(dir, file)) !== shape(content))
        .map(([file]) => `${file} is not what the task asks for`);
