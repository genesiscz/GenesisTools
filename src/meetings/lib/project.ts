import { isInteractive } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { logger } from "@genesiscz/utils/logger";
import {
    type MeetingsConfigStore,
    matchProjects,
    meetingsModeSchema,
    type ProjectMatchFacts,
    projectNameSchema,
} from "@genesiscz/utils/meetings/config";
import * as p from "@genesiscz/utils/prompts/p";
import { modeChoices } from "./engine/modes/choices";
import { MODE_DEFAULTS } from "./engine/modes/resolve";

const { log } = logger.scoped("meetings-project");

import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";

export function missingProjectWarning(record: MeetingRecord, config: MeetingsConfig): string | undefined {
    const projects = Object.entries(config.projects)
        .filter(([, project]) => (project.dictionary?.entries.length ?? 0) > 0)
        .map(([name]) => name);
    return !record.project && projects.length
        ? "This meeting has no project; project dictionaries exist (" +
              projects.join(", ") +
              "). Set it: " +
              toolCommand("meetings set", record.id, "--project", "<name>")
        : undefined;
}

/**
 * Why suggestions wait for a project (the owner's answer to M4): the term rules read the project's dictionary, so a
 * meeting with no project gets this refusal, with the command that sets one. Undefined when the meeting has one.
 */
export function projectRequired(record: MeetingRecord, config: MeetingsConfig): string | undefined {
    if (record.project) {
        return undefined;
    }

    const known = Object.keys(config.projects);
    return (
        "This meeting has no project. Suggestions use the project's dictionary. Set it: " +
        `${toolCommand("meetings set", record.id, "--project", "<name>")}. ` +
        `Known projects: ${known.length > 0 ? known.join(", ") : "none yet; a new name makes one"}.`
    );
}

const NEW_PROJECT = "\u0000new";
const NO_PROJECT = "\u0000none";

export interface ResolvedProject {
    project?: string;
    how: "flag" | "current" | "match" | "picked" | "none";
}

/**
 * The project for a meeting, in this order: `--project` (a new name joins the known projects), the meeting's own,
 * one matching rule, a choice in a terminal (matches first, then the rest, then "New project…"), and without a
 * terminal no project, so a recording never waits for a prompt.
 */
export async function resolveProject(options: {
    config: MeetingsConfigStore;
    flag?: string;
    current?: string;
    facts?: ProjectMatchFacts;
    suggested?: string[];
    /** Never prompt, even in a terminal (the daemon, `--yes`). */
    quiet?: boolean;
}): Promise<ResolvedProject> {
    if (options.flag) {
        projectNameSchema.parse(options.flag);

        if (await options.config.addProject(options.flag)) {
            ui.ok(`Added project ${options.flag} to the known projects.`);

            if (!options.quiet && isInteractive()) {
                await askProjectMode(options.config, options.flag);
            }
        }

        return { project: options.flag, how: "flag" };
    }

    if (options.current) {
        return { project: options.current, how: "current" };
    }

    const config = await options.config.read();
    const matched = matchProjects(config, options.facts ?? {});
    log.debug({ matched, facts: options.facts }, "project match");

    if (matched.length === 1) {
        return { project: matched[0], how: "match" };
    }

    if (options.quiet || !isInteractive()) {
        return { how: "none" };
    }

    const ranked = [...new Set([...matched, ...(options.suggested ?? [])])].filter((name) => name in config.projects);
    const rest = Object.keys(config.projects).filter((name) => !ranked.includes(name));
    const picked = await p.select({
        message: "Which project is this meeting for?",
        options: [
            ...ranked.map((name) => ({
                value: name,
                label: name,
                hint: matched.includes(name) ? "matches" : "similar earlier meeting",
            })),
            ...rest.map((name) => ({ value: name, label: name })),
            { value: NEW_PROJECT, label: "New project…" },
            { value: NO_PROJECT, label: "No project for now" },
        ],
    });

    if (p.isCancel(picked) || picked === NO_PROJECT) {
        return { how: "none" };
    }

    if (picked !== NEW_PROJECT) {
        return { project: String(picked), how: "picked" };
    }

    const name = await p.text({
        message: "Project name",
        validate: (value) => {
            const parsed = projectNameSchema.safeParse(value ?? "");
            return parsed.success ? undefined : parsed.error.issues[0]?.message;
        },
    });

    if (p.isCancel(name)) {
        return { how: "none" };
    }

    // A name that is known already keeps its saved mode.
    if (await options.config.addProject(name)) {
        ui.ok(`Added project ${name} to the known projects.`);
        await askProjectMode(options.config, name);
    }

    return { project: name, how: "picked" };
}

const COMMAND_DEFAULTS = "\u0000defaults";

/**
 * A new project's engine mode, asked where the project is made, so every later step of its meetings (suggest, finish,
 * the voice refresh, enrolment) runs the same one. Skipping keeps each command's default.
 */
async function askProjectMode(config: MeetingsConfigStore, project: string): Promise<void> {
    const picked = await p.select({
        message: `Which engine mode should the meetings of ${project} run?`,
        cancel: "back",
        options: [
            {
                value: COMMAND_DEFAULTS,
                label: "Each command's default",
                hint: `suggest ${MODE_DEFAULTS.suggest}, finish ${MODE_DEFAULTS.finish}`,
            },
            ...modeChoices().map((choice) => ({ value: choice.id, label: choice.id, hint: choice.description })),
        ],
    });

    if (p.isCancel(picked) || picked === COMMAND_DEFAULTS) {
        return;
    }

    const mode = meetingsModeSchema.parse(picked);
    await config.setProjectMode(project, mode);
    ui.ok(
        `Saved mode ${mode} on project ${project}. Change it: ${toolCommand("meetings projects mode", project, "<mode>")}`
    );
}
