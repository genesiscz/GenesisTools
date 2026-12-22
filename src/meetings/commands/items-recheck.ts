import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import type { MeetingsResult } from "../lib/service/api";
import { withMeetingsClient } from "../lib/service/client";
import { fail } from "../lib/shared";

interface RecheckFlags {
    apply?: boolean;
    undo?: string;
    json?: boolean;
}

function counted(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function countText(row: { lines: number; raised: number; questions: number }): string {
    return [
        counted(row.lines, "named line"),
        ...(row.raised > 0 ? [counted(row.raised, "raised range")] : []),
        ...(row.questions > 0 ? [counted(row.questions, "closed question")] : []),
    ].join(", ");
}

function printUndo({ restored, refused }: MeetingsResult<"items.undoRecheck">): void {
    out.println(`Every changed item is back in ${counted(restored.length, "meeting")}.`);

    for (const { meeting, reason } of refused) {
        out.println(`  not in ${meeting}: ${reason}`);
    }
}

function printRecheck(result: MeetingsResult<"items.recheck">): void {
    const { total } = result;

    if (result.items.length === 0 && result.skipped.length === 0) {
        out.println("No older answer decided anything outside the clip of its question.");
        return;
    }

    out.println(
        `Older answers decided what the clip of their question does not play, in ${counted(total.meetings, "meeting")}: ${countText(total)}.`
    );

    for (const row of result.meetings) {
        out.println(`  ${row.meeting}: ${countText(row)}`);
    }

    for (const { meeting, reason } of result.skipped) {
        out.println(`  not checked, ${meeting}: ${reason}`);
    }

    if (result.items.length === 0) {
        return;
    }

    if (!result.token) {
        out.println("Nothing was written. Add --apply to make the lines guesses again.");
        return;
    }

    out.println(
        `The lines are guesses again, the raised ranges are as they were before the answer, and the closed questions are open.\nBackup: ${result.backup}\nUndo: ${toolCommand("meetings", "items", "recheck", "--undo", result.token)}`
    );
}

/** `items recheck`: what older answers decided outside the clip of their question, and what `--apply` or `--undo` did about it. */
async function recheck(meeting: string | undefined, opts: RecheckFlags): Promise<void> {
    const { undo: token, apply, json } = opts;

    try {
        if (token !== undefined) {
            if (meeting !== undefined || apply) {
                throw new Error("--undo gives back one recheck in every meeting: name no meeting and no --apply");
            }

            const undone = await withMeetingsClient((client) => client.call("items.undoRecheck", { token }));

            if (json) {
                out.result(SafeJSON.stringify(undone));
            } else {
                printUndo(undone);
            }

            if (undone.refused.length > 0) {
                process.exitCode = 1;
            }

            return;
        }

        const params = { ...(meeting ? { meeting } : {}), ...(apply ? { apply } : {}) };
        const result = await withMeetingsClient((client) => client.call("items.recheck", params));

        if (json) {
            out.result(SafeJSON.stringify(result));
        } else {
            printRecheck(result);
        }
    } catch (error) {
        fail(error);
    }
}

export function registerRecheck(itemsCommand: Command, meetingRef: string): void {
    itemsCommand
        .command("recheck")
        .argument("[meeting]", `${meetingRef}; every meeting when absent`)
        .description(
            "Find the lines that answers from before 2026-12-22 named outside the clip of their question, the guesses they raised and the questions they settled"
        )
        .option("--apply", "make those lines guesses again, after a backup; prints the undo command")
        .option("--undo <token>", "give back every item that one --apply changed, in every meeting")
        .option("--json", "print the items, the counts per meeting and the undo token")
        .action((meeting: string | undefined, opts: RecheckFlags, command: Command) =>
            // `items` has a --json of its own, and Commander gives a shared flag to the parent.
            recheck(meeting, { ...opts, json: opts.json ?? command.parent?.opts<RecheckFlags>().json })
        );
}
