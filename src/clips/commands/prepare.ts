import { isInteractive } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatDuration, formatTimecode, parseTimecode } from "@genesiscz/utils/format";
import { logger, out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { actorHere } from "../lib/clip-decision";
import { DEFAULT_COUNT, prepareClips, prepareWords } from "../lib/prepare";
import { type Gate, runOf } from "../lib/prepare/follow";
import { loadFullQuality } from "../lib/prepare/full-quality";
import { LIVE_PREPARE } from "../lib/prepare/live";
import { draftRows, setDraftState } from "../lib/prepare/rows";
import { loadSettings, saveLoadSettings } from "../lib/prepare/settings";
import { type DraftRow, listPrepareFiles, type PrepareRun, readPrepareFile } from "../lib/prepare/state";
import { wordsQuestion } from "../lib/prepare/words";
import { tick } from "../lib/tick";
import { LIVE_TICK } from "../lib/tick-live";

interface PrepareFlags {
    count: string;
    from?: string;
    to?: string;
    maxMinutes?: string;
    chat: boolean;
    words?: boolean;
    transcribe?: boolean;
    json?: boolean;
}

/** In a terminal a step runs at once. The scan says how far it is. */
const straight =
    (signal: AbortSignal): Gate =>
    ({ label }, work) =>
        work({ signal, progress: (fraction) => logger.debug({ label, fraction }, "[clips] prepare") });

function wholeNumber(flag: string, value: string, most: number): number {
    const count = Number(value);

    if (!Number.isInteger(count) || count < 1 || count > most) {
        throw new Error(`${flag} "${value}" is not a whole number from 1 to ${most}`);
    }

    return count;
}

function timeOf(flag: string, value: string | undefined): number | undefined {
    const sec = value === undefined ? undefined : parseTimecode(value);

    if (sec === null) {
        throw new Error(`${flag} "${value}" is not a time such as 1:02:03`);
    }

    return sec;
}

function printer() {
    let last = "";
    return (run: PrepareRun) => {
        const line = [run.clip ? `Clip ${run.clip} of ${run.clips}` : null, run.message].filter(Boolean).join(": ");

        if (run.state === "running" && line !== last) {
            last = line;
            out.log.step(line);
        }
    };
}

function printDrafts(rows: readonly DraftRow[]): void {
    const table = createBoxTable(["CLIP", "AT", "LENGTH", "STATE", "TITLE", "WHY"]);

    for (const row of rows) {
        const state = row.ready ? row.state : "not finished";
        const length = formatDuration(row.durationSec, "s", "hms");
        table.push([row.clipId, formatTimecode(row.fromSec), length, state, row.title, row.reasons[0] ?? ""]);
    }

    out.println(table.toString());
}

function printRun(run: PrepareRun, flags: PrepareFlags): void {
    const rows = draftRows().filter((row) => row.sourceId === run.sourceId);

    if (flags.json || isQuietOutput("text")) {
        out.result({ run, drafts: rows });
        return;
    }

    out.println(run.title ?? run.source);
    printDrafts(rows);

    if (run.message) {
        out.println(run.message);
    }

    out.println(`Look at them: ${toolCommand("clips open")}   (or: ${toolCommand("clips pick")} <clip>)`);
}

/** One question for all clips. Outside a terminal it names the command and goes on without words. */
async function wantsWords(run: PrepareRun, flags: PrepareFlags): Promise<boolean> {
    if (!run.words) {
        return false;
    }

    if (flags.transcribe) {
        return true;
    }

    const question = wordsQuestion(run.words);

    if (!isInteractive() || flags.json) {
        out.log.info(`${question}. The recording has no captions. To transcribe: ${run.words.command}`);
        return false;
    }

    return p.confirm({ message: `${question}: transcribe?`, initialValue: false });
}

async function prepare(source: string, flags: PrepareFlags): Promise<void> {
    const run = await withInterrupt(
        async (signal) => {
            const options = { deps: LIVE_PREPARE, gate: straight(signal), onRun: printer(), signal };

            if (flags.words) {
                const known = draftRows().find((row) => [row.sourceId, row.clipId].includes(source));
                const saved = savedRun(known?.sourceId ?? source);
                return (await wantsWords(saved, flags)) ? prepareWords(saved.sourceId ?? source, options) : saved;
            }

            const made = await prepareClips(
                {
                    source,
                    count: wholeNumber("--count", flags.count, 20),
                    fromSec: timeOf("--from", flags.from),
                    toSec: timeOf("--to", flags.to),
                    chat: flags.chat,
                    maxMinutes: flags.maxMinutes ? wholeNumber("--max-minutes", flags.maxMinutes, 1440) : undefined,
                },
                options
            );
            return made.sourceId && (await wantsWords(made, flags)) ? prepareWords(made.sourceId, options) : made;
        },
        { handleTermination: true }
    );
    printRun(run, flags);
}

function savedRun(source: string): PrepareRun {
    const file = readPrepareFile(source) ?? listPrepareFiles().find((item) => item.source.from === source);

    if (!file) {
        throw new Error(`Nothing is prepared under ${source}. Run first: ${toolCommand("clips prepare")} ${source}`);
    }

    return runOf(file);
}

/** The old run of each day. Its task in tools daemon still calls this once, and the tick takes over what it did. */
async function daily(): Promise<void> {
    await withInterrupt((signal) => tick({ deps: LIVE_TICK, signal }), { handleTermination: true });
    out.println(
        `This is a watch for each streamer now: ${toolCommand("clips watch")} <streamer> --after prepare --count 5`
    );
}

export function registerPrepareCommands(program: Command): void {
    program
        .command("prepare <source>")
        .description(
            "make finished drafts of the best moments: of a streamer's newest recording, of a recording, or of a folder of downloaded clips"
        )
        .option("--count <n>", "how many clips; fewer when the others are weak", String(DEFAULT_COUNT))
        .option("--from <time>", "only from this time of the recording (1:02:03)")
        .option("--to <time>", "only up to this time")
        .option("--max-minutes <n>", "look at no more than this much of the recording")
        .option("--no-chat", "do not load the chat in the background when none is saved")
        .option("--words", "only the words of clips that are prepared already, and what needs words")
        .option("--transcribe", "transcribe the clips without captions on this Mac, without asking")
        .option("--json", "print the run and its drafts as JSON")
        .action(prepare);

    program
        .command("drafts")
        .description("the prepared clips and what became of them")
        .option("--json", "print them as JSON")
        .action((flags: { json?: boolean }) => {
            const rows = draftRows();

            if (flags.json || isQuietOutput("text")) {
                out.result(rows);
                return;
            }

            printDrafts(rows);
        });

    program
        .command("pick <clip...>")
        .description("choose prepared clips for the export; each one gets the best picture of its recording")
        .option("--json", "print them as JSON")
        .action(async (clips: string[], flags: { json?: boolean }) => {
            await withInterrupt(
                async (signal) => {
                    for (const clip of clips) {
                        setDraftState(clip, "picked", actorHere());
                        await loadFullQuality(clip, signal);
                    }
                },
                { handleTermination: true }
            );
            const rows = draftRows().filter((row) => clips.includes(row.clipId));

            if (flags.json || isQuietOutput("text")) {
                out.result(rows);
                return;
            }

            printDrafts(rows);
        });

    program
        .command("prepare-daily [streamer...]", { hidden: true })
        .description('the name of "watch" before each streamer had his own')
        .allowUnknownOption()
        .action(daily);

    program
        .command("prepare-load")
        .description("how hard prepare may work this Mac")
        .option("--max-load <percent>", "scans and transcriptions work at most this share of the time")
        .option("--threads <n>", "a transcription takes at most this many CPU threads")
        .option("--json", "print the setting as JSON")
        .action(async (flags: { maxLoad?: string; threads?: string; json?: boolean }) => {
            const load =
                flags.maxLoad || flags.threads
                    ? await saveLoadSettings({
                          ...(flags.maxLoad ? { maxLoad: Number(flags.maxLoad) } : {}),
                          ...(flags.threads ? { threads: Number(flags.threads) } : {}),
                      })
                    : await loadSettings();

            if (flags.json || isQuietOutput("text")) {
                out.result(load);
                return;
            }

            out.println(`At most ${load.maxLoad}% of the time and ${load.threads} threads`);
        });
}
