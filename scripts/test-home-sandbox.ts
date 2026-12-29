/**
 * The macOS kernel sandbox around `bun test`: no test, and no program a test starts, can write into the home folder.
 *
 * It is the last layer. The preloads redirect what our code writes, and `env.tools.getHome()` never names the real home in
 * a test. Neither sees a raw `node:fs` call with a path from `homedir()`, a `git` or `sh` child, or a program that
 * reads no variable of ours. The kernel does: such a write fails with "Operation not permitted" and names its path.
 *
 * No imports but node builtins on purpose: the runner loads this before `node_modules` is known to be present.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** `0` runs the tests without the sandbox, to tell whether it causes a failure. */
export const HOME_SANDBOX_VARIABLE = "GENESIS_TOOLS_TEST_HOME_SANDBOX";

/** Folders in the home that hold only what a tool can make again: bun's transpiler cache, compiler and browser caches. */
const CACHES = [".bun", ".cache", "Library/Caches"];

/** Programs that cannot start inside a sandbox: `ps` and `top` are setuid, and a sandbox cannot hold a second one. */
// lint-rules-ignore: a path in the sandbox profile, nothing is started here
const OUTSIDE = ["/bin/ps", "/usr/bin/top", SANDBOX_EXEC];

/** A Chromium brings its own sandbox and crashed in this one. The tests start it headless on a profile of their own. */
const BROWSERS = '#"/(Google Chrome|Chromium|Brave Browser|Microsoft Edge)[^/]*[.]app/Contents/MacOS/[^/]+$"';

/** The profile and the paths it names. Paths go in as parameters, so none of them is ever read as profile text. */
export function homeSandboxArgs({ home, writable }: { home: string; writable: string[] }): string[] {
    const profile = [
        "(version 1)",
        "(allow default)",
        '(deny file-write* (subpath (param "HOME")))',
        ...writable.map((_, index) => `(allow file-write* (subpath (param "WRITABLE_${index}")))`),
        // The start line of each process (process-mark.ts) goes to the real log on purpose: it names the test file of a
        // bun crash report. The preload appends it, and it holds no value of any argument.
        '(allow file-write* (regex (string-append "^" (regex-quote (param "HOME")) "/[.]genesis-tools/logs/[0-9-]+-processes[.]jsonl$")))',
        ...OUTSIDE.map((path) => `(allow process-exec (literal "${path}") (with no-sandbox))`),
        `(allow process-exec (regex ${BROWSERS}) (with no-sandbox))`,
    ].join("\n");
    const paths = [`HOME=${home}`, ...writable.map((path, index) => `WRITABLE_${index}=${path}`)];

    return [SANDBOX_EXEC, ...paths.flatMap((path) => ["-D", path]), "-p", profile];
}

function real(path: string): string {
    return existsSync(path) ? realpathSync(path) : path;
}

export interface HomeSandboxOptions {
    /** The checkout: its reports, `node_modules` and coverage stay writable when it lies in the home. */
    root: string;
    env: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    /** Whether a sandbox can start here. Inside another one (an agent's shell) macOS refuses it. */
    canStart?: () => boolean;
    /** Told once per call when the tests run without the block, though nobody switched it off. */
    warn?: (message: string) => void;
}

/** The command inside the sandbox, or the command as it is where there is none. */
export function insideHomeSandbox(command: string[], options: HomeSandboxOptions): string[] {
    const isOff = options.env[HOME_SANDBOX_VARIABLE] === "0" || options.env.GENESIS_TOOLS_TEST_ALLOW_REAL_HOME === "1";

    if (isOff || (options.platform ?? process.platform) !== "darwin") {
        return command;
    }

    if (!(options.canStart ?? sandboxStarts)()) {
        options.warn?.(
            "sandbox-exec did not start here, so macOS does NOT block a write of a test into your home folder. The other layers still hold."
        );
        return command;
    }

    const home = real(homedir());
    const writable = [real(options.root), ...CACHES.map((folder) => real(join(home, folder)))];
    return [...homeSandboxArgs({ home, writable }), ...command];
}

let starts: boolean | undefined;

/** Whether sandbox-exec starts a program here. A probe without an answer counts as no, which `insideHomeSandbox` reports. */
export function sandboxStarts(): boolean {
    const probe = ["-p", "(version 1)(allow default)", "/usr/bin/true"];
    starts ??= spawnSync(SANDBOX_EXEC, probe, { timeout: 10_000 }).status === 0;
    return starts;
}
