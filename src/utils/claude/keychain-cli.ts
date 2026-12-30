import { env } from "@genesiscz/utils/env";
import { isTestProcess } from "@genesiscz/utils/test-process";

export interface SecurityCliResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}

/**
 * The one door to the `security` CLI. Claude Code's login item is machine-global: a test that reached it
 * would read, or overwrite, the user's real login. So the real door refuses under `bun test` (RUN_KEYCHAIN=1
 * opts in), and tests replace `run` with a fake that records every call.
 */
export const claudeKeychainCli = {
    async run(args: string[], stdin?: string): Promise<SecurityCliResult> {
        if (isTestProcess() && !env.isFlag("RUN_KEYCHAIN")) {
            throw new Error(
                "The security CLI is blocked under bun test: Claude Code's keychain login is machine-global. " +
                    "Fake claudeKeychainCli.run instead."
            );
        }

        const proc = Bun.spawn({
            cmd: ["security", ...args],
            stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
            stdout: "pipe",
            stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
        ]);

        return { exitCode, stdout, stderr };
    },
};
