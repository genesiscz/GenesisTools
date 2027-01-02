/**
 * `utility`: the person does not feel it, and it starves while programs of the normal class fill the Mac. For work
 * that takes many cores and has no time limit of its own. `normal`: for tests, which have one, and for checks of one
 * core, which nobody feels and an agent waits for. There is no `nice`: three probes showed no effect.
 */
export type JobClass = "utility" | "normal";

/** How a job learns its number of workers. Without it the job runs as it is and is only counted. */
export interface WorkerNumber {
    /** The flag that the shim adds, or `null` when our own code reads the variable `GT_POOL_CORES`. */
    flag: string | null;
    /** The flags with which the caller says the number. One with a number wins and is counted, one without stops ours. */
    own: readonly string[];
}

export interface KindRow {
    title: string;
    /** The workers it can use, and what it counts with. The one number of a kind, day and night. */
    cores: number;
    class: JobClass;
    /**
     * How its command line starts, as the program sees its arguments: `node *bin/jest`. `*` is any text. The first row
     * that fits wins, and the shims are generated from these words. A package script (`bun run test`) has no row: the
     * program that it starts meets the door by itself.
     */
    starts: readonly string[];
    /** The lock that the tool takes by itself, one key for one lock: in one folder, or on this Mac. */
    key?: { name: string; of: "folder" | "mac" };
    workers?: WorkerNumber;
}

export type KindTable = Readonly<Record<string, KindRow>>;

const swiftFolder = { name: "swift", of: "folder" } as const;
/** All that takes the lock of a Swift tree (`withAppBuildSlot`), so nobody waits inside it. One key for each tree. */
const appTree = { name: "app", of: "folder" } as const;
const swiftJobs = { flag: "--jobs", own: ["--jobs", "-j"] } as const;
/** npm, pnpm and yarn arrive as `node <their file> run test`, and what they start arrives as `node <the tool>`. */
const bin = (...tools: string[]): string[] => tools.map((tool) => `node *bin/${tool}`);

/**
 * One row for each kind. A new kind is one row here, or one entry of `pool.kinds` in the config. The numbers are
 * seeds, except for the type check, the suite and Swift: `pool.busy` measures the rest.
 */
export const POOL_KINDS = {
    // The two rows of the app also stand for a worktree whose code has no `withTurn` yet.
    "app-build": {
        title: "app build",
        cores: 4,
        class: "utility",
        key: appTree,
        workers: { flag: null, own: ["--jobs", "-j"] },
        starts: [
            "bun *src/macos/index.ts permissions build",
            "bun * macos permissions build",
            "bun *scripts/native/swift-package.ts build",
            "bun *scripts/native/kit-catalog.ts",
        ],
    },
    "app-test": {
        title: "app tests",
        cores: 4,
        class: "normal",
        key: appTree,
        workers: { flag: null, own: ["--jobs", "-j"] },
        starts: [
            "bun *src/macos/index.ts permissions test",
            "bun * macos permissions test",
            "bun *scripts/native/swift-package.ts test",
        ],
    },
    "swift-build": {
        title: "swift build",
        cores: 4,
        class: "utility",
        key: swiftFolder,
        workers: swiftJobs,
        starts: ["swift build"],
    },
    "swift-test": {
        title: "swift test",
        cores: 4,
        class: "normal",
        key: swiftFolder,
        workers: swiftJobs,
        starts: ["swift test"],
    },
    xcode: {
        title: "xcodebuild",
        cores: 8,
        class: "utility",
        workers: { flag: "-jobs", own: ["-jobs"] },
        starts: ["xcodebuild"],
    },
    "test-suite": {
        title: "parallel tests",
        cores: 10,
        class: "normal",
        workers: { flag: null, own: ["--parallel"] },
        starts: [
            "bun *scripts/test.ts --parallel",
            "bun *scripts/test.ts * --parallel",
            "bun *scripts/test.ts --parallel=*",
            "bun *scripts/test.ts * --parallel=*",
        ],
    },
    "bun-parallel": {
        title: "parallel bun tests",
        cores: 10,
        class: "normal",
        starts: ["bun test --parallel", "bun test * --parallel", "bun test --parallel=*", "bun test * --parallel=*"],
    },
    "js-tests": {
        title: "jest or vitest",
        cores: 8,
        class: "normal",
        workers: { flag: "--maxWorkers", own: ["--maxWorkers", "-w", "--runInBand", "-i"] },
        starts: bin("jest", "jest.js", "vitest", "vitest.mjs"),
    },
    nx: { title: "nx", cores: 8, class: "normal", starts: bin("nx test", "nx run-many", "nx affected", "nx lint") },
    tests: { title: "tests", cores: 1, class: "normal", starts: ["bun *scripts/test.ts", "bun test"] },
    typecheck: {
        title: "type check",
        cores: 1,
        class: "normal",
        starts: [...bin("tsc-rs", "tsc", "tsgo", "vue-tsc"), "bun *scripts/ci/typecheck.ts"],
    },
    lint: {
        title: "lint",
        cores: 1,
        class: "normal",
        starts: [...bin("eslint", "biome"), "bun *scripts/ci/lint-rules.ts"],
    },
    install: {
        title: "package install",
        cores: 1,
        class: "normal",
        starts: [
            "bun install",
            "bun add",
            "bun i",
            "php *composer install",
            "php *composer update",
            "php *composer require",
            ...bin("npm ci", "npm install", "npm i", "pnpm install", "pnpm i", "yarn install", "yarn add"),
        ],
    },
    "web-build": {
        title: "web build",
        cores: 4,
        class: "utility",
        starts: bin("vite build", "next build", "nuxt build", "nx build", "expo export"),
    },
    browser: { title: "browser tests", cores: 2, class: "normal", starts: bin("playwright test", "nx e2e") },
    "php-parallel": {
        title: "PHP tests, parallel",
        cores: 6,
        class: "normal",
        workers: { flag: "--processes", own: ["--processes", "-p"] },
        starts: [
            "php *artisan test --parallel",
            "php *artisan test * --parallel",
            "php *bin/pest --parallel",
            "php *bin/pest * --parallel",
            "php *bin/paratest",
        ],
    },
    php: {
        title: "PHP tests",
        cores: 1,
        class: "normal",
        starts: ["php *artisan test", "php *bin/phpunit", "php *bin/pest"],
    },
    /** It starts one process for each core and has no flag for fewer. */
    phpstan: { title: "PHP analysis", cores: 8, class: "utility", starts: ["php *bin/phpstan"] },
    video: { title: "video work", cores: 8, class: "utility", starts: ["ffmpeg"] },
} as const satisfies KindTable;

export type PoolKind = keyof typeof POOL_KINDS;

/** These only ask a program about itself, or take no time. */
export const NOT_HEAVY = [
    "* --help",
    "* --version",
    "* -version",
    "* -list",
    "* --show-bin-path",
    "* -showBuildSettings",
    "* -showsdks",
    "* -showdestinations",
    "ffmpeg * -frames:v 1",
    "ffmpeg * -vframes 1",
] as const;

/**
 * These run tests also with `--version`: Bun hands it to the test run. Asked before `NOT_HEAVY`, and the row of the
 * command line decides then.
 */
export const RUNS_ANYWAY = [
    "bun test --version",
    "bun test * --version",
    "bun *scripts/test.ts --version",
    "bun *scripts/test.ts * --version",
] as const;

/**
 * A server or a watcher never ends: it, and all that its session starts below it, runs outside the pool while it
 * lives. The flags are asked before the kinds (`jest --watch`), the words after them (`xcodebuild -scheme dev` is a
 * build).
 */
export const WATCHERS = ["* --watch", "* --watchAll"] as const;
export const SERVERS = ["* dev", "* serve", "* start", "* preview", "* ui"] as const;

const programOf = (start: string): string => start.split(" ")[0];

/** The programs that need a shim: the first word of every start. */
export function shimPrograms(kinds: KindTable = POOL_KINDS): string[] {
    return [...new Set(Object.values(kinds).flatMap((row) => row.starts.map(programOf)))].sort();
}

/** The rows of one program, in the order in which they are asked. */
export function startsOf(program: string, kinds: KindTable): { kind: string; starts: string[] }[] {
    return Object.entries(kinds).flatMap(([kind, row]) => {
        const starts = row.starts.filter((start) => programOf(start) === program);
        return starts.length > 0 ? [{ kind, starts }] : [];
    });
}

/** A start as patterns of a sh `case`: the words alone, and the words with more behind them. */
export function shellPatterns(start: string): string[] {
    const text = start.replace(/[^\w./*-]/g, (char) => `\\${char}`);
    return [text, `${text}\\ *`];
}

/** Whether a command line starts like this: the rule of the shim in TypeScript. */
function fits(start: string, line: string): boolean {
    const source = start.split("*").map((part) => part.replace(/[^\w ]/g, "\\$&"));
    return new RegExp(`^${source.join(".*")}( |$)`, "s").test(line);
}

/** The kind of a command line (`swift build --jobs 4`), or null when it is no job. */
export function kindOf(line: string, kinds: KindTable = POOL_KINDS): string | null {
    const isQuestion = !RUNS_ANYWAY.some((start) => fits(start, line)) && NOT_HEAVY.some((start) => fits(start, line));

    if (isQuestion || WATCHERS.some((start) => fits(start, line))) {
        return null;
    }

    return Object.entries(kinds).find(([, row]) => row.starts.some((start) => fits(start, line)))?.[0] ?? null;
}

const ONE_WORKER: ReadonlySet<string> = new Set(["--runInBand", "-i"]);

/**
 * What the caller says about the workers: a number, `"its own"` when a flag of its own is there without one (or a
 * `--` hands the rest of the line to somebody else), or null when it says nothing.
 */
export function callersWorkers(
    workers: WorkerNumber,
    args: readonly string[],
    cpus: number
): number | "its own" | null {
    for (const [at, arg] of args.entries()) {
        if (arg === "--") {
            return "its own";
        }

        for (const flag of workers.own) {
            const isShort = /^-[a-z]$/.test(flag);
            const attached = arg.startsWith(`${flag}=`)
                ? arg.slice(flag.length + 1)
                : isShort && /^\d+$/.test(arg.slice(2)) && arg.startsWith(flag)
                  ? arg.slice(2)
                  : null;

            if (arg !== flag && attached === null) {
                continue;
            }

            if (ONE_WORKER.has(flag)) {
                return 1;
            }

            const [, number, percent] = /^(\d+)(%?)$/.exec(attached ?? args[at + 1] ?? "") ?? [];

            if (number) {
                return Math.max(1, percent ? Math.round((cpus * Number(number)) / 100) : Number(number));
            }

            // `--parallel` alone asks for a number, every other flag alone keeps what its program does.
            return workers.flag === null ? null : "its own";
        }
    }

    return null;
}
