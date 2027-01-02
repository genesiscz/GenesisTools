import { logger } from "@genesiscz/utils/logger";
import { PAUSE_SCOPES } from "@genesiscz/utils/power";
import { clock } from "@genesiscz/utils/power/words";
import type { Command } from "commander";
import pc from "picocolors";
import { parseDurationFlag } from "../lib/args";
import { unwrap } from "../lib/cli";
import { CLI_BY, openPower } from "../lib/context";
import { pauseLines, savedStatus } from "../lib/format";
import { scopeFlag } from "../lib/scope-flag";

const { log, out } = logger.scoped("power");

export function registerPause(power: Command): void {
    power
        .command("pause")
        .description("Pause the rules: every gate (of a scope) runs, for a while or until resumed")
        .argument("[duration]", "how long (30m, 2h); empty pauses until start")
        .option("--scope [scope]", `which rules: ${PAUSE_SCOPES.join(", ")} (default all)`)
        .option("--reason <text>", "why (shown in the status)")
        .action(async (duration: string | undefined, opts: { scope?: string | boolean; reason?: string }) => {
            const scope = await scopeFlag("pause", opts.scope);
            if (scope === null) {
                return;
            }

            let forMs: number | null = null;
            if (duration !== undefined) {
                forMs = unwrap(parseDurationFlag({ flag: "duration", text: duration, minMs: 1_000 }));
                if (forMs === null) {
                    return;
                }
            }

            const { methods } = await openPower();
            const view = await methods.pause({ scope: scope ?? "all", forMs, by: CLI_BY, reason: opts.reason });
            const until = forMs === null ? "until resumed" : `until ${clock(Date.now() + forMs)}`;
            out.log.success(`Rules paused (${scope ?? "all"}) ${until}: those gates run. ${savedStatus(view)}`);
            log.debug({ pauses: pauseLines(view.pauses) }, "power: pause state");
        });

    for (const verb of ["start", "resume"] as const) {
        power
            .command(verb)
            .description(`End the pause: the rules apply again${verb === "resume" ? " (same as start)" : ""}`)
            .option("--scope [scope]", `which pause to end: ${PAUSE_SCOPES.join(", ")} (default every pause)`)
            .action(async (opts: { scope?: string | boolean }) => {
                const scope = await scopeFlag(verb, opts.scope);
                if (scope === null) {
                    return;
                }

                const { methods } = await openPower();
                const view = await methods.resume({ scope: scope ?? "every", by: CLI_BY });
                const left = pauseLines(view.pauses);
                const ended =
                    left.length === 0
                        ? "The rules apply again."
                        : `Pause of ${scope} ended; still paused: ${pc.yellow(left.join("; "))}`;
                out.log.success(`${ended} ${savedStatus(view)}`);
            });
    }
}
