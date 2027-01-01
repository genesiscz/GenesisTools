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

/** What an agent runs on the item it works on; `rest` is what stands after the id. */
export function workItemCommand(
    verb: "accept" | "claim" | "comment" | "finish" | "release" | "reply",
    id: string,
    rest = ""
): string {
    return `${toolCommand("work", verb)} ${id}${rest === "" ? "" : ` ${rest}`}`;
}

/** Installs the daemon task that runs the work items' triggers every five minutes. */
export function workTriggersInstallCommand(): string {
    return toolCommand("work triggers-install");
}

/** Turns an integration on or names what it may read and where its items go. */
export function workIntegrationUseCommand(id: string, flags: string): string {
    return `${toolCommand("work integration-use")} ${id} ${flags}`;
}

/** One intake pass of an integration, by hand. */
export function workIntakeRunCommand(id: string, flags: string): string {
    return `${toolCommand("work intake-run")} --integration ${id} ${flags}`;
}

/** Installs the daemon task that runs the intake every five minutes. */
export function workIntakeInstallCommand(): string {
    return toolCommand("work intake-install");
}

/** Makes a routine, turns it on or off, or changes when and where it tells. */
export function workRoutineSetCommand(id: string, flags: string): string {
    return `${toolCommand("work routine-set", id)} ${flags}`;
}

/** Installs the daemon task that tells the routines that are due. */
export function workRoutinesInstallCommand(): string {
    return toolCommand("work routines-install");
}

/** Lists every person that somebody waits for. */
export function workWaitsCommand(): string {
    return `${toolCommand("work waits")} --days 0`;
}

/** Notes that the owner reminded a person. */
export function workRemindedCommand(who: string): string {
    return toolCommand("work reminded", who);
}

/** Proposes the week: what an item needs and on which days. */
export function workWeekCommand(): string {
    return toolCommand("work week");
}

/** Proposes the week without reading the calendar. */
export function workWeekWithoutCalendarCommand(): string {
    return toolCommand("work week", "--without-calendar");
}

/** Lists the saved item templates of the work dashboard. */
export function workTemplatesCommand(): string {
    return toolCommand("work ui-get", "work.templates");
}
