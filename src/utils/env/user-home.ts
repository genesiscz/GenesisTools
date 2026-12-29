import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isInTemporaryFolder } from "@genesiscz/utils/fs/temp-folder";
import { getTrimmed, isFlag } from "./env-core";
import { isTestFile, TEST_TMP_PREFIX, testProcessSignals } from "./test-signals";

/** The deliberate opt-out: a live test that has to see the real accounts and data. */
export const ALLOW_REAL_HOME_FLAG = "GENESIS_TOOLS_TEST_ALLOW_REAL_HOME";

let isTold = false;

/**
 * The home folder that every path below it starts from, also a data root whose own variable (`GENESIS_TOOLS_HOME`,
 * `GROK_HOME`, …) is not set: the user's home, but in a test process a folder of its own that does not exist yet. A test
 * that names another home in `HOME` gets that one.
 *
 * The variable is missing in a test more often than it looks. About 130 test files unset it in their teardown, a worker
 * gets the variables of the start of the test process, and `bun test` in a subfolder reads no bunfig.toml, so it runs no
 * preload at all. Each of them used to mean the user's real data: on 2026-12-29 `bun test --version` in `src/clips/lib`
 * ran 71 files there and wrote their fixtures into the real clips folder.
 */
export function userHome(entrypoint: string = globalThis.Bun?.main ?? ""): string {
    // Bun's `homedir()` keeps the `HOME` of the start, so a difference is one that this process made.
    const named = getTrimmed("HOME") ?? homedir();
    const signals = isFlag(ALLOW_REAL_HOME_FLAG) ? [] : testProcessSignals(entrypoint);

    if (signals.length === 0 || named !== homedir() || isInTemporaryFolder(named)) {
        return named;
    }

    // Built on each call and never created here: the test preload moves the temp folder after the first modules asked. The
    // logger opens its file that early, and the name puts the folder among those that a later run sweeps.
    const home = join(tmpdir(), `${TEST_TMP_PREFIX}no-home-${process.pid}-${Math.round(performance.timeOrigin)}`);

    // The runtime flag has leaked into a user's tmux server twice. There an empty home would look like lost data, so a
    // program that carries one signal alone says where it looks and why. A program that a test starts carries two.
    if (!isTold && signals.length === 1 && !isTestFile(entrypoint)) {
        isTold = true;
        process.stderr.write(
            `[test-home] ${signals.join(", ")}: this process counts as a test, so it uses the empty home ${home}. ` +
                `In a normal terminal, unset the variable.\n`
        );
    }

    return home;
}
