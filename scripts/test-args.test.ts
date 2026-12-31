import { expect, test } from "bun:test";
import {
    DEFAULT_MAX_MINUTES,
    explicitPathArgs,
    firstFailure,
    fullRunPhases,
    maxRunMs,
    profileArgs,
    withPoolWorkers,
    withSerialIsolation,
} from "./test-args";

test("a serial run gets per-file isolation, like a parallel one", () => {
    expect(withSerialIsolation(["src/cmux"])).toEqual(["src/cmux", "--isolate"]);
    expect(withSerialIsolation([])).toEqual(["--isolate"]);
});

test("a parallel run, or an explicit isolation choice, is left alone", () => {
    expect(withSerialIsolation(["--parallel", "src/cmux"])).toEqual(["--parallel", "src/cmux"]);
    expect(withSerialIsolation(["--parallel=4"])).toEqual(["--parallel=4"]);
    expect(withSerialIsolation(["src/cmux", "--isolate"])).toEqual(["src/cmux", "--isolate"]);
    expect(withSerialIsolation(["src/cmux", "--no-isolate"])).toEqual(["src/cmux", "--no-isolate"]);
});

test("a leading path survives --profile without --jobs", () => {
    // The documented shape `bun scripts/test.ts <paths> --profile`: index 0 is the path, and
    // `args.indexOf("--jobs")` is -1, which used to exclude exactly that index.
    expect(profileArgs(["src/du", "--profile"], 8)).toEqual({ jobs: 8, roots: ["src/du"] });
    expect(profileArgs(["src/du", "src/port", "--profile"], 4)).toEqual({
        jobs: 4,
        roots: ["src/du", "src/port"],
    });
});

test("--jobs consumes only its own value", () => {
    expect(profileArgs(["--jobs", "3", "src/du", "--profile"], 8)).toEqual({ jobs: 3, roots: ["src/du"] });
    expect(profileArgs(["src/du", "--jobs", "3", "--profile"], 8)).toEqual({ jobs: 3, roots: ["src/du"] });
});

test("no positional path leaves the roots empty for the caller's own default", () => {
    expect(profileArgs(["--profile"], 8)).toEqual({ jobs: 8, roots: [] });
    expect(profileArgs(["--profile", "--jobs", "2"], 8)).toEqual({ jobs: 2, roots: [] });
});

test("a --jobs value that is not a positive count falls back to the default", () => {
    // `Array.from({ length: Math.min(NaN, files.length) })` is EMPTY, so a bad `--jobs`
    // profiled zero files and reported "0 file(s) failed" with exit 0 — a silent green.
    expect(profileArgs(["--profile", "--jobs"], 8)).toEqual({ jobs: 8, roots: [] });
    expect(profileArgs(["--profile", "--jobs", "abc"], 8)).toEqual({ jobs: 8, roots: [] });
    expect(profileArgs(["--profile", "--jobs", "0"], 8)).toEqual({ jobs: 8, roots: [] });
    expect(profileArgs(["--profile", "--jobs", "-2"], 8)).toEqual({ jobs: 8, roots: [] });
});

test("a fractional --jobs value is floored, never zero", () => {
    expect(profileArgs(["--profile", "--jobs", "2.7"], 8)).toEqual({ jobs: 2, roots: [] });
});

test("whitespace-only GENESIS_TOOLS_TEST_MAX_MINUTES keeps the default tripwire", () => {
    // `Number(" ")` is 0, which used to take the disable-the-tripwire branch.
    const warnings: string[] = [];
    const warn = (message: string) => {
        warnings.push(message);
    };

    expect(maxRunMs(" ", warn)).toBe(DEFAULT_MAX_MINUTES * 60_000);
    expect(maxRunMs("\t\n", warn)).toBe(DEFAULT_MAX_MINUTES * 60_000);
    expect(maxRunMs("", warn)).toBe(DEFAULT_MAX_MINUTES * 60_000);
    expect(maxRunMs(undefined, warn)).toBe(DEFAULT_MAX_MINUTES * 60_000);
    expect(warnings).toEqual([]);
});

test("a non-numeric GENESIS_TOOLS_TEST_MAX_MINUTES falls back to the default, not off", () => {
    const warnings: string[] = [];
    expect(maxRunMs("fifteen", (message) => warnings.push(message))).toBe(DEFAULT_MAX_MINUTES * 60_000);
    expect(warnings).toEqual([
        `GENESIS_TOOLS_TEST_MAX_MINUTES=fifteen is not a number — using ${DEFAULT_MAX_MINUTES}m`,
    ]);
});

test("0 disables the tripwire, a positive count is minutes in ms", () => {
    const warn = () => {};
    expect(maxRunMs("0", warn)).toBe(0);
    expect(maxRunMs("  0  ", warn)).toBe(0);
    expect(maxRunMs("2", warn)).toBe(120_000);
    expect(maxRunMs("  3  ", warn)).toBe(180_000);
});

const PHASE_OPTIONS = {
    excludes: ["**/*.spec.ts"],
    loadSensitive: ["src/a/slow.test.ts"],
    ownProcess: ["src/q/record.test.ts", "src/q/other.test.ts"],
    parallelTimeoutMs: 20_000,
};

test("a full run is the parallel bulk, the serial phase, then one process per own-process file", () => {
    const phases = fullRunPhases({ ...PHASE_OPTIONS, args: ["--parallel"] });

    expect(phases.map((phase) => [phase.kind, phase.name])).toEqual([
        ["parallel", "parallel"],
        ["serial", "serial"],
        ["own-process", "src/q/record.test.ts"],
        ["own-process", "src/q/other.test.ts"],
    ]);
    expect(phases[1].testArgs).toEqual(["src/a/slow.test.ts"]);
    expect(phases[2].testArgs).toEqual(["src/q/record.test.ts"]);
    expect(phases[3].testArgs).toEqual(["src/q/other.test.ts"]);
    expect(phases[2].banner).toBe("own-process phase 1/2: src/q/record.test.ts");
});

test("the parallel bulk ignores every serial and own-process file", () => {
    const [parallel] = fullRunPhases({ ...PHASE_OPTIONS, args: ["--parallel"] });

    expect(parallel.testArgs).toEqual([
        "--parallel",
        "--timeout=20000",
        "--path-ignore-patterns=**/*.spec.ts",
        "--path-ignore-patterns=src/a/slow.test.ts",
        "--path-ignore-patterns=src/q/record.test.ts",
        "--path-ignore-patterns=src/q/other.test.ts",
    ]);
});

test("several runners share the bulk, and only the first one runs the files that need a quiet machine", () => {
    const part = (shard: string) => fullRunPhases({ ...PHASE_OPTIONS, args: ["--parallel", `--shard=${shard}`] });
    const [first, second] = [part("1/2"), part("2/2")];

    expect(first[0].testArgs).toContain("--shard=1/2");
    expect(first.map((phase) => phase.kind)).toEqual(["parallel", "serial", "own-process", "own-process"]);
    expect(first.slice(1).some((phase) => phase.testArgs.some((arg) => arg.startsWith("--shard")))).toBe(false);
    expect(second.map((phase) => phase.kind)).toEqual(["parallel"]);
    expect(second[0].testArgs).toContain("--shard=2/2");
    // Still left out of the bulk of the second runner, so nobody runs them beside other files.
    expect(second[0].testArgs).toContain("--path-ignore-patterns=src/a/slow.test.ts");
    expect(part("1/1").map((phase) => phase.kind)).toHaveLength(4);
    expect(() => part("3/2")).toThrow("names no part");
    expect(() => part("x")).toThrow("names no part");
});

test("later phases drop both --parallel forms and keep the rest of the caller's argv", () => {
    const phases = fullRunPhases({ ...PHASE_OPTIONS, args: ["--parallel=4", "--bail", "--timeout=9000"] });

    expect(phases[0].testArgs.slice(0, 3)).toEqual(["--parallel=4", "--bail", "--timeout=9000"]);
    expect(phases[0].testArgs).not.toContain("--timeout=20000");

    for (const phase of phases.slice(1)) {
        expect(phase.testArgs.some((arg) => arg.startsWith("--parallel"))).toBe(false);
        expect(phase.testArgs.slice(0, 2)).toEqual(["--bail", "--timeout=9000"]);
    }
});

test("an empty list adds no phase, so no phase is a pathless bun test of the whole repo", () => {
    const phases = fullRunPhases({ ...PHASE_OPTIONS, args: ["--parallel"], loadSensitive: [], ownProcess: [] });

    expect(phases.map((phase) => phase.kind)).toEqual(["parallel"]);
});

test("each phase of a coverage run writes its own lcov and junit file, so the last phase cannot overwrite the bulk", () => {
    const phases = fullRunPhases({
        ...PHASE_OPTIONS,
        args: [
            "--parallel",
            "--coverage",
            "--coverage-dir=/tmp/cov/",
            "--reporter=junit",
            "--reporter-outfile",
            "r.xml",
        ],
    });

    expect(phases.map((phase) => phase.testArgs.filter((arg) => arg.startsWith("--coverage-dir")))).toEqual([
        ["--coverage-dir=/tmp/cov/0-parallel"],
        ["--coverage-dir=/tmp/cov/1-serial"],
        ["--coverage-dir=/tmp/cov/2-own-process"],
        ["--coverage-dir=/tmp/cov/3-own-process"],
    ]);
    expect(phases[1].testArgs).toContain("--reporter-outfile=r.1-serial.xml");
    expect(phases[1].testArgs).not.toContain("r.xml");
});

test("coverage without a folder splits bun's default coverage folder, and a single phase is left alone", () => {
    const phases = fullRunPhases({ ...PHASE_OPTIONS, args: ["--coverage"] });

    expect(phases[2].testArgs).toContain("--coverage-dir=coverage/2-own-process");

    const [only] = fullRunPhases({ ...PHASE_OPTIONS, args: ["--coverage"], loadSensitive: [], ownProcess: [] });

    expect(only.testArgs.some((arg) => arg.startsWith("--coverage-dir"))).toBe(false);
});

test("the run exits with the first phase that failed", () => {
    expect(firstFailure([0, 0, 0])).toBe(0);
    expect(firstFailure([0, 1, 137])).toBe(1);
    expect(firstFailure([0, 0, 137])).toBe(137);
    expect(firstFailure([])).toBe(0);
});

test("a flag's value in the next argument is not a test path, so a full run stays a full run", () => {
    expect(explicitPathArgs(["--parallel", "--coverage", "--reporter=junit", "--reporter-outfile", "r.xml"])).toEqual(
        []
    );
    expect(explicitPathArgs(["--coverage-dir", "/tmp/cov", "--timeout", "9000", "-t", "name"])).toEqual([]);
    expect(explicitPathArgs(["--parallel", "4", "--bail", "1"])).toEqual([]);
});

test("a path after a flag is still a path, and so is one after a flag written with =", () => {
    expect(explicitPathArgs(["--parallel", "src/cmux"])).toEqual(["src/cmux"]);
    expect(explicitPathArgs(["--timeout=9000", "src/du", "--bail", "src/port"])).toEqual(["src/du", "src/port"]);
    expect(explicitPathArgs(["src/a.test.ts", "--coverage"])).toEqual(["src/a.test.ts"]);
});

test("the later phases drop a --parallel count given as its own argument, so no phase gets a stray filter", () => {
    const phases = fullRunPhases({ ...PHASE_OPTIONS, args: ["--parallel", "4", "--bail", "src/x.test.ts"] });

    expect(phases[0].testArgs.slice(0, 2)).toEqual(["--parallel", "4"]);

    for (const phase of phases.slice(1)) {
        expect(phase.testArgs).not.toContain("4");
        expect(phase.testArgs).toContain("src/x.test.ts");
    }
});

test("a bare --parallel gets the workers of the pool, and a number of the caller stays", () => {
    expect(withPoolWorkers(["--parallel", "src/cmux"], "6")).toEqual(["--parallel=6", "src/cmux"]);
    expect(withPoolWorkers(["--parallel", "4"], "6")).toEqual(["--parallel", "4"]);
    expect(withPoolWorkers(["--parallel=4"], "6")).toEqual(["--parallel=4"]);
    expect(withPoolWorkers(["src/cmux"], "6")).toEqual(["src/cmux"]);
    expect(withPoolWorkers(["--parallel"], undefined)).toEqual(["--parallel"]);
    expect(withPoolWorkers(["--parallel"], "many")).toEqual(["--parallel"]);
});
