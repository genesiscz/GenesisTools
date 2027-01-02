import { logger } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { openPower } from "../lib/context";
import { renderStatus } from "../lib/render";

const { out } = logger.scoped("power");

/** Without a subcommand: the power now, the rules, and the work that would not start now. */
export function registerStatus(power: Command): void {
    power.option("--json", "the status view as JSON").action(async (opts: { json?: boolean }) => {
        const { methods } = await openPower();
        const view = await methods.view({});
        if (opts.json) {
            out.result(view);
            return;
        }

        renderStatus(view);
    });
}
