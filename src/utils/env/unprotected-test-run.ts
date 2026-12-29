import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isTestFile } from "./test-signals";

/** Set on `globalThis` by the first entry of `[test].preload` (`src/utils/bun/preload-test-mark.ts`). */
export const TEST_PRELOAD_MARK = Symbol.for("genesis-tools.test-preload");

const SANDBOX_PRELOAD = join("src", "utils", "bun", "preload-test-sandbox.ts");

function real(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return path;
    }
}

interface RunFacts {
    /** The file the runtime was started for: under `bun test` it is the test file. */
    entrypoint: string;
    /** Whether the test preload ran in this process. */
    preloaded: boolean;
    /** The checkout that holds this module. */
    root: string;
}

/**
 * Why this process must not run its tests, or `null`.
 *
 * Bun reads `bunfig.toml` from the current folder only. So `bun test` in any other folder, and `bun test --version`,
 * which is no version question but a test run, executes the tests with no preload: no sandbox home, no blocked
 * keychain, no blocked clipboard. A test file of another repository that uses this package is not ours to judge.
 */
export function unprotectedTestRun({ entrypoint, preloaded, root }: RunFacts): string | null {
    if (preloaded || !isTestFile(entrypoint) || !existsSync(join(root, SANDBOX_PRELOAD))) {
        return null;
    }

    const file = relative(real(root), real(entrypoint));

    // On Windows the way to another drive is an absolute path.
    if (file.startsWith(`..${sep}`) || file === "" || isAbsolute(file)) {
        return null;
    }

    return (
        `\n[test] REFUSED: ${file} runs without the test protection, so it would use your real ~/.genesis-tools.\n` +
        `[test] Bun reads bunfig.toml only from the current folder (${process.cwd()}), and the protection is a preload there.\n` +
        `[test] Run:  cd ${root} && bun run test ${file}\n` +
        `[test] ("bun test --version" also runs the tests. The version is "bun --version".)\n`
    );
}

/** Ends the whole `bun test` process before its first test when the preload did not run. */
export function refuseUnprotectedTestRun(): void {
    const entrypoint = globalThis.Bun?.main ?? "";

    // First and cheap: every `tools` start passes here.
    if (!isTestFile(entrypoint)) {
        return;
    }

    const refusal = unprotectedTestRun({
        entrypoint,
        preloaded: Reflect.get(globalThis, TEST_PRELOAD_MARK) === true,
        root: join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."),
    });

    if (refusal === null) {
        return;
    }

    process.stderr.write(refusal);
    process.exit(1);
}
