import { describe, expect, mock, test } from "bun:test";
import { logger } from "@genesiscz/utils/logger";
import { _setLaunchctlRunnerForTests, kickstartLaunchd } from "@genesiscz/utils/process/launchd-agent";

describe("launchd swallowed-error logging", () => {
    test("kickstartLaunchd logs a failed launchctl kickstart -k", async () => {
        if (process.platform !== "darwin") {
            return;
        }

        const warnSpy = mock((..._args: unknown[]) => {});
        const original = logger.warn;
        logger.warn = warnSpy as typeof logger.warn;
        const calls: string[][] = [];
        _setLaunchctlRunnerForTests(async (args) => {
            calls.push([...args]);
            return { exitCode: 113, stdout: "", stderr: "Could not find service" };
        });

        try {
            expect(await kickstartLaunchd("com.genesis-tools.test.nonexistent-service")).toBe(false);

            expect(calls).toEqual([
                ["kickstart", "-k", `gui/${process.getuid?.()}/com.genesis-tools.test.nonexistent-service`],
            ]);
            expect(warnSpy).toHaveBeenCalled();
            const [payload] = warnSpy.mock.calls[0] ?? [];
            expect((payload as { label?: string }).label).toBe("com.genesis-tools.test.nonexistent-service");
        } finally {
            logger.warn = original;
            _setLaunchctlRunnerForTests(null);
        }
    });
});
