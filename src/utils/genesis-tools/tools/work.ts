import { toolCommand } from "@genesiscz/utils/cli/tool-command";

/**
 * The `tools work` lines the work store names in its messages and method docs. It imports only `toolCommand()`,
 * because the browser bundle of the work dashboard loads the method table that uses it.
 */

/** Shows one work item; `section` narrows the output (`refs`). */
export function workShowCommand(id: string, section?: string): string {
    const show = `${toolCommand("work show")} ${id}`;
    return section === undefined ? show : `${show} --section ${section}`;
}

/** Installs the daemon task that runs the work items' triggers every five minutes. */
export function workTriggersInstallCommand(): string {
    return toolCommand("work triggers-install");
}

/** Lists the saved item templates of the work dashboard. */
export function workTemplatesCommand(): string {
    return toolCommand("work ui-get", "work.templates");
}
