import { isInteractive } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";

/** `tools x login`: the one step of the `profile` driver that a person must do. */
export function registerLoginCommand(program: Command): void {
    program
        .command("login")
        .description(
            "Open the tool's own browser profile in a window, so you can sign in to X once. Reads that need an account use it later without a window."
        )
        .action(async () => {
            if (!isInteractive()) {
                out.log.error("Only a person can sign in. Run it in a terminal: tools x login");
                process.exitCode = 1;
                return;
            }

            const { signInToProfile } = await import("../lib/browser/profile");
            const { ok, message } = await withInterrupt((signal) =>
                signInToProfile({
                    signal,
                    onOpen: (app) => out.log.info(`Sign in to X in the ${app} window. It closes when you are done.`),
                })
            );

            if (ok) {
                out.log.success(message);
            } else {
                out.log.error(message);
                process.exitCode = 1;
            }
        });
}
