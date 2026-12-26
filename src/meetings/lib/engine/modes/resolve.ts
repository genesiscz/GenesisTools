import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig, MeetingsConfigStore, MeetingsModeName } from "@genesiscz/utils/meetings/config";
import { MEETING_UNCHANGED, type MeetingRecord, type MeetingStore } from "@genesiscz/utils/meetings/record";
import { type ModeChoice, modeChoices } from "./choices";

const { log } = logger.scoped("meetings-mode");

/**
 * The commands that plan a meeting, each with the mode it runs when neither the call, the meeting nor its project names
 * one. Both run `automatic`: `suggest` once ran `legacy`, and on a meeting that the engine had finished it renamed lines
 * and added questions past the limit (ADR 0073). The voice refresh and the voice enrolment run `suggest`, so they take
 * its row.
 */
export const MODE_DEFAULTS = {
    suggest: "automatic",
    finish: "automatic",
} as const satisfies Record<string, MeetingsModeName>;
export type ModeCommand = keyof typeof MODE_DEFAULTS;

/** Where a resolved mode came from: the call's flag, the meeting's saved mode, its project's, or the command's default. */
export type ModeSource = "flag" | "meeting" | "project" | "default";

interface SavedMode {
    readonly mode: MeetingsModeName;
    readonly from: "meeting" | "project";
}

export interface ResolvedMode {
    readonly mode: MeetingsModeName;
    readonly from: ModeSource;
    readonly command: ModeCommand;
    /** The meeting's project, when it has one. */
    readonly project?: string;
    /** The saved mode a flag replaced for this call, when the two differ. */
    readonly overrides?: SavedMode;
}

/**
 * The one rule every command uses: the call's flag, else the mode saved on the meeting, else the mode of the meeting's
 * project, else the command's own default (`MODE_DEFAULTS`).
 */
export function resolveMode(input: {
    command: ModeCommand;
    flag?: MeetingsModeName;
    record: Pick<MeetingRecord, "mode" | "project">;
    config: Pick<MeetingsConfig, "projects">;
}): ResolvedMode {
    const { command, flag, record } = input;
    const project = record.project;
    const projectMode = project ? input.config.projects[project]?.mode : undefined;
    const saved: SavedMode | undefined = record.mode
        ? { mode: record.mode, from: "meeting" }
        : projectMode
          ? { mode: projectMode, from: "project" }
          : undefined;
    const base = { command, ...(project ? { project } : {}) };
    let resolved: ResolvedMode;

    if (flag) {
        resolved = { ...base, mode: flag, from: "flag", ...(saved && saved.mode !== flag ? { overrides: saved } : {}) };
    } else if (saved) {
        resolved = { ...base, ...saved };
    } else {
        resolved = { ...base, mode: MODE_DEFAULTS[command], from: "default" };
    }

    log.debug({ resolved, saved, flag }, "meeting mode resolved");
    return resolved;
}

function savedWhere(from: SavedMode["from"], project: string | undefined): string {
    return from === "meeting" ? "saved on this meeting" : `saved on project ${project}`;
}

/** One line for a person: the mode and why it runs ("automatic, saved on project work"). */
export function describeMode(resolved: ResolvedMode): string {
    switch (resolved.from) {
        case "flag":
            return resolved.overrides
                ? `${resolved.mode}, from --mode for this call instead of ${resolved.overrides.mode} ${savedWhere(resolved.overrides.from, resolved.project)}`
                : `${resolved.mode}, from --mode`;
        case "meeting":
        case "project":
            return `${resolved.mode}, ${savedWhere(resolved.from, resolved.project)}`;
        case "default":
            return `${resolved.mode}, the default of ${resolved.command} (nothing saved)`;
        default: {
            const never: never = resolved.from;
            return never;
        }
    }
}

/** What every mode report offers a picker: the modes with their words, and what a level that saves none runs. */
export interface ModeOffer {
    readonly choices: readonly ModeChoice[];
    readonly defaults: typeof MODE_DEFAULTS;
}

function modeOffer(): ModeOffer {
    return { choices: modeChoices(), defaults: MODE_DEFAULTS };
}

export interface MeetingModeReport extends ModeOffer {
    readonly meeting: string;
    readonly project?: string;
    /** What is saved on each level; absent when nothing is. */
    readonly saved: { readonly meeting?: MeetingsModeName; readonly project?: MeetingsModeName };
    /** The mode each command runs on this meeting now, with where it came from. */
    readonly commands: Readonly<Record<ModeCommand, ResolvedMode>>;
}

export function meetingModeReport(record: MeetingRecord, config: Pick<MeetingsConfig, "projects">): MeetingModeReport {
    const projectMode = record.project ? config.projects[record.project]?.mode : undefined;
    const commands = {
        suggest: resolveMode({ command: "suggest", record, config }),
        finish: resolveMode({ command: "finish", record, config }),
    } satisfies Record<ModeCommand, ResolvedMode>;
    return {
        meeting: record.id,
        ...(record.project ? { project: record.project } : {}),
        saved: { ...(record.mode ? { meeting: record.mode } : {}), ...(projectMode ? { project: projectMode } : {}) },
        commands,
        ...modeOffer(),
    };
}

function changeOf(mode: MeetingsModeName | undefined, clear: boolean | undefined): "read" | "save" | "clear" {
    if (mode && clear) {
        throw new Error("Give a mode or --clear, not both.");
    }

    return mode ? "save" : clear ? "clear" : "read";
}

/**
 * `meetings mode <meeting> [mode]` for every door: without a mode it only reads; with one it saves it on the meeting;
 * `clear` removes the meeting's own mode, so its project's (or the command's default) applies again.
 */
export async function meetingMode(options: {
    store: MeetingStore;
    config: MeetingsConfigStore;
    record: MeetingRecord;
    mode?: MeetingsModeName;
    clear?: boolean;
}): Promise<MeetingModeReport> {
    const { store, record, mode } = options;
    const change = changeOf(mode, options.clear);
    const saved =
        change === "read"
            ? record
            : await store.update(
                  record.id,
                  { command: "mode", change: mode ? `mode ${mode}` : "mode cleared" },
                  (current) => {
                      if (current.mode === mode) {
                          return MEETING_UNCHANGED;
                      }

                      if (mode) {
                          current.mode = mode;
                      } else {
                          delete current.mode;
                      }
                  }
              );
    return meetingModeReport(saved, await options.config.read());
}

export interface ProjectModeReport extends ModeOffer {
    readonly project: string;
    readonly mode?: MeetingsModeName;
    /** What each command runs on a meeting of this project that saves no mode of its own. */
    readonly commands: Readonly<Record<ModeCommand, MeetingsModeName>>;
}

/**
 * `meetings projects mode <project> [mode]` for every door: read, save or `clear` the project's mode. An unknown project
 * is refused, so a typo never reads as "no mode".
 */
export async function projectMode(options: {
    config: MeetingsConfigStore;
    project: string;
    mode?: MeetingsModeName;
    clear?: boolean;
}): Promise<ProjectModeReport> {
    const { config, project, mode } = options;
    const change = changeOf(mode, options.clear);
    let projects: MeetingsConfig["projects"];

    if (change === "read") {
        projects = (await config.read()).projects;

        if (!projects[project]) {
            throw new Error(`No project ${project}. The known ones: ${Object.keys(projects).join(", ") || "none"}`);
        }
    } else {
        projects = (await config.setProjectMode(project, mode)).projects;
    }

    const saved = projects[project]?.mode;
    return {
        project,
        ...(saved ? { mode: saved } : {}),
        commands: { suggest: saved ?? MODE_DEFAULTS.suggest, finish: saved ?? MODE_DEFAULTS.finish },
        ...modeOffer(),
    };
}
