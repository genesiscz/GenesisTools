import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { PAUSE_SCOPES } from "@genesiscz/utils/power";

/** `--scope [dev|tooling]` of pause, start and resume: the picker in a TTY, the list of values otherwise. */
export function scopeFlag(subcommand: string, given: unknown) {
    return pickEnumFlag({
        tool: toolCommand(`macos battery ${subcommand}`),
        subcommand: ["battery", subcommand],
        flag: "--scope",
        given,
        values: PAUSE_SCOPES,
    });
}
