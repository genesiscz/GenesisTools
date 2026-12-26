import { suggestCommand } from "@genesiscz/utils/cli";
import { ui } from "@genesiscz/utils/cli/ui";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import { createBoxTable } from "@genesiscz/utils/table";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import type { Command } from "commander";
import { QUEUE_LIMIT, type QuestionQueue, queueLimit } from "../lib/queue/schema";
import { questionQueue } from "../lib/queue/source";
import { fail, TOOL } from "../lib/shared";

interface QueueOptions {
    project?: string;
    all?: boolean;
    limit?: string;
    json?: boolean;
}

function print(queue: QuestionQueue, project?: string): void {
    if (!queue.questions.length) {
        ui.info(`No open speaker questions${project ? ` in ${project}` : ""}.`);
        return;
    }

    const table = createBoxTable(["LINES", "MEETING", "QUESTION", "AT", "NAMED NOW", "ASKS"]);

    for (const one of queue.questions) {
        const others = one.meetings.length - 1;
        const place = [one.title, one.meeting, ...(others ? [`+ ${others} more`] : [])];
        const sure = one.confidence === undefined ? "" : ` ${Math.round(one.confidence * 100)} %`;
        table.push([
            String(one.settles),
            place.map(escapeTerminalControls).join("\n"),
            one.label,
            formatClock(one.fromSec),
            escapeTerminalControls(`${one.suggested ?? ""}${sure}`),
            escapeTerminalControls(one.text),
        ]);
    }

    out.println(table.toString());
    const { questions, settles, meetings } = queue.total;
    const more = questions > queue.questions.length ? `, the first ${queue.questions.length} shown (--limit)` : "";
    ui.dim(`${questions} questions about ${settles} open lines in ${meetings} meetings${more}`);
    const listen = ["listen", "--queue", ...(project ? ["--project", project] : [])];
    ui.info(`Answer them by ear, in this order: ${suggestCommand(TOOL, { replaceCommand: listen })}`);
}

async function showQueue(opts: QueueOptions): Promise<void> {
    if (opts.project && opts.all) {
        fail("--project and --all exclude each other; without both the queue holds every project.");
        return;
    }

    try {
        const limit = queueLimit(opts.limit) ?? QUEUE_LIMIT;
        const { suggest } = (await new MeetingsConfigStore().read()).global;
        const queue = await questionQueue({
            store: new MeetingStore(),
            applyAbove: suggest.applyAbove,
            limit,
            ...(opts.project ? { project: opts.project } : {}),
        });

        if (opts.json) {
            out.result(SafeJSON.stringify(queue, null, 2));
        } else {
            print(queue, opts.project);
        }
    } catch (error) {
        fail(error);
    }
}

export function registerQueueCommand(program: Command): void {
    program
        .command("queue")
        .description(
            "The open speaker questions of every meeting, the one whose answer reaches the most open lines first; reads only"
        )
        .option("--project <name>", "only questions whose answer reaches a meeting of this project")
        .option("--all", "every project (the default)")
        .option("--limit <n>", `questions to show (default ${QUEUE_LIMIT}); the total counts all of them`)
        .option("--json", "print the typed queue")
        .action(showQueue);
}
