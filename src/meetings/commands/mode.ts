import { ui } from "@genesiscz/utils/cli/ui";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import {
    MEETINGS_MODES,
    MeetingsConfigStore,
    type MeetingsModeName,
    meetingsModeSchema,
} from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { Command } from "commander";
import { describeMode, meetingMode, projectMode } from "../lib/engine/modes/resolve";
import { fail, unknownMeetingText } from "../lib/shared";

interface ModeOptions {
    clear?: boolean;
    json?: boolean;
}

function row(key: string, value: string): void {
    ui.kv(key, value, 22);
}

function parseMode(given: string | undefined): MeetingsModeName | undefined {
    if (given === undefined) {
        return undefined;
    }

    const parsed = meetingsModeSchema.safeParse(given);

    if (!parsed.success) {
        throw new Error(`Unknown mode "${given}". The modes: ${MEETINGS_MODES.join(", ")}.`);
    }

    return parsed.data;
}

async function meetingModeAction(ref: string, given: string | undefined, opts: ModeOptions): Promise<void> {
    try {
        const store = new MeetingStore();
        const record = store.resolve(ref);

        if (!record) {
            fail(unknownMeetingText(store, ref));
            return;
        }

        const report = await meetingMode({
            store,
            config: new MeetingsConfigStore(),
            record,
            ...(given !== undefined ? { mode: parseMode(given) } : {}),
            ...(opts.clear ? { clear: true } : {}),
        });

        if (opts.json) {
            out.result(SafeJSON.stringify(report, null, 2));
            return;
        }

        row("meeting", report.meeting);
        row("project", report.project ?? "none");
        row("saved on the meeting", report.saved.meeting ?? "none");
        row("saved on the project", report.saved.project ?? "none");
        row("suggest runs", describeMode(report.commands.suggest));
        row("finish runs", describeMode(report.commands.finish));
    } catch (err) {
        fail(err);
    }
}

/** `meetings projects mode <project> [mode]`: registered under `projects` by `registerProjectsCommand`. */
export async function projectModeAction(project: string, given: string | undefined, opts: ModeOptions): Promise<void> {
    try {
        const report = await projectMode({
            config: new MeetingsConfigStore(),
            project,
            ...(given !== undefined ? { mode: parseMode(given) } : {}),
            ...(opts.clear ? { clear: true } : {}),
        });

        if (opts.json) {
            out.result(SafeJSON.stringify(report, null, 2));
            return;
        }

        row("project", report.project);
        row("mode", report.mode ?? "none saved; each command runs its default");
        row("suggest runs", report.commands.suggest);
        row("finish runs", report.commands.finish);
    } catch (err) {
        fail(err);
    }
}

export const MODE_ARGUMENT = `the mode: ${MEETINGS_MODES.join(", ")}; none reads what is saved`;

export function registerModeCommand(program: Command): void {
    program
        .command("mode")
        .argument("<meeting>", "meeting id, a unique prefix, last, or wisprflow:<id>")
        .argument("[mode]", MODE_ARGUMENT)
        .description(
            "Show or save the engine mode of a meeting: suggest, finish, the voice refresh and enrolment all run it (the meeting's own mode, else its project's)"
        )
        .option("--clear", "remove the meeting's own mode, so its project's (or each command's default) applies")
        .option("--json", "print { meeting, project?, saved, commands } as JSON")
        .action(meetingModeAction);
}
