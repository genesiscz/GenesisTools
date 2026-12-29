import { env } from "@genesiscz/utils/env";

/**
 * The environment of a program that a test starts, most often with a home of its own. The logger's daily pass is off in it:
 * in a fresh home that pass puts new programs into the home and starts them, the test then deletes the home, and macOS is
 * still checking the files. On 2026-12-29 that crashed syspolicyd twice, and nothing could be started for 151 seconds.
 */
export function testChildEnv(own: Record<string, string> = {}): Record<string, string | undefined> {
    return { ...env.getProcessEnv(), GENESIS_TOOLS_NO_DAILY_COMPRESS: "1", ...own };
}
