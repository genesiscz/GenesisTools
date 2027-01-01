import { isInteractive, suggestCommand } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { formatTimecode } from "@genesiscz/utils/format";
import { logger, out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { learnSound } from "../lib/measure/learn-sound";
import { measureRecording, planMeasure } from "../lib/measure/measure";
import { ASK_FROM_SEC, MEASURE_GROUPS, type MeasureGroup, type MeasurePlan, planSentence } from "../lib/measure/plan";
import type { SignalsFile } from "../lib/measure/results";

interface MeasureFlags {
    signals: string;
    from?: string;
    to?: string;
    maxLoad: string;
    learnSound?: string;
    dryRun?: boolean;
    yes?: boolean;
    json?: boolean;
}

/** "faces,voice" or "all"; throws with the names when one is unknown. */
export function groupsOf(text: string): MeasureGroup[] {
    const asked = text.split(",").map((name) => name.trim());

    if (asked.includes("all")) {
        return [...MEASURE_GROUPS];
    }

    const unknown = asked.filter((name) => !MEASURE_GROUPS.some((group) => group === name));

    if (unknown.length > 0) {
        throw new Error(`--signals takes ${MEASURE_GROUPS.join(", ")} or all, not "${unknown.join(", ")}"`);
    }

    return MEASURE_GROUPS.filter((group) => asked.includes(group));
}

function secondsOf(value: string | undefined, flag: string): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const parts = value.split(":").map(Number);

    if (parts.length > 3 || parts.some((part) => !Number.isFinite(part) || part < 0)) {
        throw new Error(`${flag} takes seconds or h:mm:ss, not "${value}"`);
    }

    return parts.reduce((sum, part) => sum * 60 + part, 0);
}

function printPlan(plan: MeasurePlan): void {
    const table = createBoxTable(["STEP", "LENGTH", "ABOUT", "TO LOAD"]);

    for (const { title, leftSec, seconds, megabytes } of plan.stages) {
        table.push([title, formatTimecode(leftSec), `${seconds} s`, `${megabytes} MB`]);
    }

    out.println(table.toString());
    out.println(`Together ${planSentence(plan)}.`);
}

const TOP = 3;

function printSignals({ vod, signals }: SignalsFile): void {
    out.println(`${vod.title} (${formatTimecode(vod.durationSec)})`);
    const table = createBoxTable(["SIGNAL", "TIMES", "THE STRONGEST"]);

    const isOn = ({ offBecause }: SignalsFile["signals"][number]) => offBecause === null;

    for (const { title, missing, spans } of signals.filter(isOn)) {
        const best = [...spans].sort((a, b) => b.score - a.score).slice(0, TOP);
        table.push([
            title,
            missing ? "-" : String(spans.length),
            missing ??
                best
                    .map((span) => `${formatTimecode(span.peakSec)} ${span.say} (${Math.round(span.score * 100)}%)`)
                    .join("\n"),
        ]);
    }

    out.println(table.toString());
    const off = signals.filter((signal) => !isOn(signal)).map(({ title }) => title);

    if (off.length > 0) {
        out.println(`Switched off, because they named the wrong thing when somebody looked: ${off.join(", ")}.`);
    }
}

/** Whether a long run may start: a person answers in a terminal, elsewhere only --yes says it. */
async function mayStart(plan: MeasurePlan, flags: MeasureFlags): Promise<boolean> {
    if (flags.yes || plan.seconds < ASK_FROM_SEC) {
        return true;
    }

    if (isInteractive()) {
        const answer = await p.confirm({ message: `This takes ${planSentence(plan)}. Start it?`, initialValue: true });
        return answer === true;
    }

    logger.error(`This takes ${planSentence(plan)}, so it does not start without a yes.`);
    logger.info(suggestCommand("tools clips", { add: ["--yes"] }));
    process.exitCode = 1;
    return false;
}

export function registerMeasureCommand(program: Command): void {
    program
        .command("measure <recording>")
        .description(
            "what the streamer does in a whole recording: laughs, shouts, his face, the game. It needs no chat"
        )
        .option("--signals <groups>", `${MEASURE_GROUPS.join(", ")} or all, separated by commas`, "all")
        .option("--from <time>", "start here (seconds or h:mm:ss)")
        .option("--to <time>", "stop here")
        .option("--max-load <percent>", "how much of the time the Mac may work on it", "80")
        .option(
            "--learn-sound <id>",
            "make the print of a sound that a game always plays the same way, from --from to --to (0.3 to 4 s), as JSON for a game pack"
        )
        .option("--dry-run", "only say what would be read, how long it takes and how much it loads")
        .option("--yes", "start a long run without asking")
        .option("--json", "print the signals (with --dry-run the plan) as JSON")
        .action(async (url: string, flags: MeasureFlags) => {
            const maxLoad = Number(flags.maxLoad);

            if (!(maxLoad >= 5 && maxLoad <= 100)) {
                throw new Error("--max-load takes a percentage from 5 to 100");
            }

            if (flags.learnSound) {
                if (flags.dryRun) {
                    throw new Error("--learn-sound has no --dry-run: it reads the sound and makes the print");
                }

                const [fromSec, toSec] = [secondsOf(flags.from, "--from"), secondsOf(flags.to, "--to")];

                if (fromSec === undefined || toSec === undefined) {
                    throw new Error("--learn-sound needs --from and --to: the place where the sound is heard alone");
                }

                const id = flags.learnSound;
                out.result(await withInterrupt((signal) => learnSound({ url, id, fromSec, toSec, signal })));
                return;
            }

            const input = {
                url,
                groups: groupsOf(flags.signals),
                fromSec: secondsOf(flags.from, "--from"),
                toSec: secondsOf(flags.to, "--to"),
                maxLoad,
            };
            const asJson = Boolean(flags.json) || isQuietOutput("text");
            const plan = await planMeasure(input);

            if (flags.dryRun) {
                if (asJson) {
                    out.result(plan);
                } else {
                    printPlan(plan);
                }

                return;
            }

            if (!(await mayStart(plan, flags))) {
                return;
            }

            let tenth = 0;
            const { file } = await withInterrupt(
                (signal) =>
                    measureRecording({
                        ...input,
                        signal,
                        onWait: (holder) =>
                            out.log.info(
                                `The Mac is busy: ${holder?.what ?? "other heavy work"}. This starts after it.`
                            ),
                        onProgress: ({ fraction }) => {
                            const now = Math.floor(fraction * 10);

                            if (now > tenth) {
                                tenth = now;
                                out.log.info(`${now * 10}% read`);
                            }
                        },
                    }),
                { handleTermination: true }
            );

            if (asJson) {
                out.result(file);
            } else {
                printSignals(file);
            }
        });
}
