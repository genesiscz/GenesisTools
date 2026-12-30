import { getRaw, isFlag } from "./env-core";

/**
 * Set by the `[test] preload` entries in `bunfig.toml`, which bun applies to `bun test` and to
 * nothing else. It is the only signal that survives into a subprocess a test spawns.
 */
export const TEST_RUNTIME_FLAG = "GENESIS_TOOLS_TEST_RUNTIME";

/** The name prefix of the temp root the test preload gives each test process, which later runs sweep when it is old. */
export const TEST_TMP_PREFIX = "gt-test-tmp-";

/** The names that `bun test` runs: `a.test.ts`, `a_test.ts`, `a.spec.ts` and `a_spec.ts`. */
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/;

export function isTestFile(path: string): boolean {
    return TEST_FILE.test(path);
}

/**
 * Every test signal this process carries. The module reads nothing but the raw variables, so the env facade itself can
 * ask; everybody else goes through `@genesiscz/utils/test-process`, which says what each signal is worth.
 */
export function testProcessSignals(entrypoint: string = globalThis.Bun?.main ?? ""): string[] {
    const signals: string[] = [];

    if (getRaw("NODE_ENV") === "test") {
        signals.push("NODE_ENV=test");
    }

    if (isTestFile(entrypoint)) {
        signals.push("Bun.main is a test file");
    }

    if (isFlag(TEST_RUNTIME_FLAG)) {
        signals.push(`${TEST_RUNTIME_FLAG}=1 from the bun test preload`);
    }

    // vitest keeps a NODE_ENV that is already set, as bun does, and its entrypoint is no test file.
    if (getRaw("VITEST") === "true") {
        signals.push("VITEST=true");
    }

    return signals;
}
