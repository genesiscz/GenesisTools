import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, UnknownProjectError } from "@genesiscz/utils/meetings/config";

const { log } = logger.scoped("meetings-settings");

/** Where a value came from: the project, the setting for every project, or the default of the code. */
export type SettingSource = "project" | "global" | "default";

/** A setting's value with where it came from. `unknown` is a saved value this version does not know. */
export interface Resolved<T> {
    readonly value: T;
    readonly from: SettingSource;
    readonly unknown?: string;
}

/** What a setting or a choice means to a person. */
export interface SettingWords {
    readonly title: string;
    readonly description: string;
}

/** What each level saves for one key. */
export interface SavedLevels {
    readonly project?: string;
    readonly global?: string;
}

/** The one rule for a setting that a project can override: the project's value, else the global one, else none. */
export function savedSetting({ project, global }: SavedLevels): Resolved<string | undefined> {
    if (project !== undefined) {
        return { value: project, from: "project" };
    }

    return global === undefined ? { value: undefined, from: "default" } : { value: global, from: "global" };
}

/**
 * One closed choice by the same rule. A value this version does not know runs as `whenUnknown`, which is the careful
 * side of the choice, and is reported.
 */
export function chooseSetting<T extends string>(
    key: string,
    levels: SavedLevels,
    options: { values: readonly T[]; fallback: T; whenUnknown: T }
): Resolved<T> {
    const saved = savedSetting(levels);

    if (saved.value === undefined) {
        return { value: options.fallback, from: "default" };
    }

    const known = options.values.find((value) => value === saved.value);

    if (known !== undefined) {
        return { value: known, from: saved.from };
    }

    log.warn({ key, saved, whenUnknown: options.whenUnknown }, "a saved meetings setting is unknown to this version");
    return { value: options.whenUnknown, from: saved.from, unknown: saved.value };
}

/** What each level saves, as a report shows it: a level that saves nothing is absent. */
export function shownLevels({ project, global }: SavedLevels): SavedLevels {
    return { ...(project ? { project } : {}), ...(global ? { global } : {}) };
}

/** The values to pick from, as a report shows them. */
export function choiceRows(choices: Record<string, SettingWords>): Array<SettingWords & { id: string }> {
    return Object.entries(choices).map(([id, words]) => ({ id, ...words }));
}

/** A project named by hand must exist, so a typo never reads as "nothing saved". */
export function refuseUnknownProject(config: Pick<MeetingsConfig, "projects">, project: string | undefined): void {
    if (project !== undefined && !Object.hasOwn(config.projects, project)) {
        throw new UnknownProjectError(
            project,
            `No project ${project}. The known ones: ${Object.keys(config.projects).join(", ") || "none"}`
        );
    }
}

/** Where a row's value comes from, for a line of a command. */
export function settingOrigin(row: { from: SettingSource; unknown?: string }, project: string | undefined): string {
    const where = { project: `saved on project ${project}`, global: "saved for every project", default: "the default" };
    const unknown = row.unknown ? `; the saved "${row.unknown}" is unknown to this version` : "";
    return `${where[row.from]}${unknown}`;
}
