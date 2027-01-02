import { Command } from "commander";
import { registerCheck } from "./check";
import { registerExplain } from "./explain";
import { registerLog } from "./log";
import { registerPause } from "./pause";
import { registerRules } from "./rules";
import { registerStatus } from "./status";
import { registerWatch } from "./watch";

/** Every command, below `tools power` or below its older name. */
export function registerPowerCommands(power: Command): void {
    // `power --json` is the status; a subcommand's own `--json` (`power rules --json`) stays with it.
    power.enablePositionalOptions();
    registerStatus(power);
    registerLog(power);
    registerExplain(power);
    registerRules(power);
    registerCheck(power);
    registerPause(power);
    registerWatch(power);
}

/** `tools macos battery`, the older name: scripts outside this repository call it and read its exit codes. */
export function registerBatteryCommand(program: Command): void {
    const battery = new Command("battery").description(
        "Battery, power signals and the power rules that hold expensive work on battery (the same as: tools power)"
    );
    registerPowerCommands(battery);
    program.addCommand(battery);
}
