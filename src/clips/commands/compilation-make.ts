import { runFaceProcess } from "@app/recorder/lib/library";
import { isInteractive } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { agentHere } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { renderStill } from "../lib/clip-still";
import { ASK_ABOUT_WORK, WorkAsks } from "../lib/compilation/ask";
import { type BuildRequest, buildCompilation, layPlan } from "../lib/compilation/build";
import { redoCompilation, undoCompilation } from "../lib/compilation/edit-plan";
import { exportCompilation } from "../lib/compilation/export";
import { clearOldParts, forgetCompilation } from "../lib/compilation/keep";
import { stillOfWhole } from "../lib/compilation/still";
import { readCompilation } from "../lib/compilation/store";
import { QUALITIES } from "../lib/compilation/types";
import { chaptersNow } from "../lib/compilation/view";
import { clock, type JsonFlag, oneOf, quiet, secondsOf, show, showNow } from "./compilation-output";

interface BuildFlags extends JsonFlag {
    loseWork?: boolean;
}

/** Runs a build or an export with its progress, and says how to go on when a person's work would be lost. */
async function made<T>(
    flags: BuildFlags,
    work: (request: Omit<BuildRequest, "id" | "quality">) => Promise<T>
): Promise<T> {
    if (flags.loseWork && agentHere() !== null) {
        throw new Error(ASK_ABOUT_WORK);
    }

    try {
        return await withInterrupt((signal) =>
            work({
                signal,
                confirmed: flags.loseWork,
                deps: { renderExport: runFaceProcess },
                progress: (_, message) => quiet(flags) || (isInteractive() && out.log.info(message)),
            })
        );
    } catch (error) {
        throw error instanceof WorkAsks
            ? new Error(`Somebody changed this video in the editor. ${error.message} Do it with --lose-work`)
            : error;
    } finally {
        clearOldParts();
    }
}

export function registerMaking(compilation: Command): void {
    compilation
        .command("build <video>")
        .description(
            "render the clips that changed and join all of them to the film under the edit. The notes, transitions and cards are only in the edit then; export makes the file that has them"
        )
        .option("--quality [which]", `draft for the editor, full for an export: ${QUALITIES.join(", ")}`, "draft")
        .option("--lose-work", "go on although something that somebody did in the editor has no place any more")
        .option("--json", "print as JSON")
        .action(async (id: string, flags: BuildFlags & { quality: string | true }) => {
            const quality = await oneOf("build", "--quality", flags.quality, QUALITIES);

            if (!quality) {
                return;
            }

            const answer = await made(flags, (request) => buildCompilation({ id, quality, ...request }));
            const { rendered, reused, seconds, movie, measured } = answer;
            show(
                flags,
                answer,
                `${clock(seconds)}: ${rendered.length} rendered, ${reused.length} there already.\n${movie}\nThis is the film under the edit, without its notes. The file to watch or to send: ${toolCommand("clips compilation export")} ${id}\nTook ${clock(measured.totalSec)}: parts ${measured.partsSec} s, join ${measured.joinSec} s, write ${measured.writeSec} s`
            );
        });

    compilation
        .command("export <video>")
        .description("make the finished file in full quality, with the notes, the transitions, the cards and the music")
        .option("--lose-work", "go on although something that somebody did in the editor has no place any more")
        .option("--json", "print as JSON")
        .action(async (id: string, flags: BuildFlags) => {
            const answer = await made(flags, (request) => exportCompilation({ id, ...request }));
            const { path, loudness } = answer;
            show(flags, answer, `${path}\n${loudness.to === null ? "No sound" : `${loudness.to} LUFS`}`);
        });

    compilation
        .command("chapters <video>")
        .description("the chapters for the text of a YouTube video")
        .option("--json", "print as JSON")
        .action(async (id: string, flags: JsonFlag) => {
            const chapters = await chaptersNow(id);
            show(flags, chapters, chapters.why ?? chapters.text);
        });

    compilation
        .command("still <video> <time>")
        .description("a picture of one second of the finished video, as it is now")
        .option("--width <pixels>", "its width", "960")
        .option("--json", "print as JSON")
        .action(async (id: string, time: string, flags: JsonFlag & { width: string }) => {
            const [atSec, width] = [secondsOf(time, "The time"), Number(flags.width)];
            const still = await withInterrupt((signal) =>
                stillOfWhole({ id, atSec, width, render: renderStill, signal })
            );
            show(flags, still, still.path);
        });

    compilation
        .command("reset <video> <items...>")
        .description('give elements that were changed in the editor back to the plan, as "show" names them')
        .option("--json", "print as JSON")
        .action(async (id: string, items: string[], flags: JsonFlag) => {
            await layPlan(id, new Set(items));
            await showNow(id, flags);
        });

    for (const [name, doing, step] of [
        ["undo", "take the last change of the plan back", undoCompilation],
        ["redo", "do the change again that was taken back", redoCompilation],
    ] as const) {
        compilation
            .command(`${name} <video>`)
            .description(doing)
            .option("--json", "print as JSON")
            .action(async (id: string, flags: JsonFlag) => {
                await step(id);
                await showNow(id, flags);
            });
    }

    compilation
        .command("forget <video>")
        .description("delete the video, its parts and its clip; the clips in it stay")
        .option("--json", "print as JSON")
        .action((id: string, flags: JsonFlag) => {
            forgetCompilation(id);
            show(flags, { id, forgotten: true }, `${id} is in the trash.`);
        });

    compilation
        .command("open <video>")
        .description("open the Clips window")
        .action(async (id: string) => {
            readCompilation(id);
            const { openWindow } = await import("./open");
            await openWindow();
        });
}
