import { isInteractive } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { logger, out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { movieOf } from "../lib/clip-proposals";
import { type Cover, makeCover } from "../lib/cover";
import { type Box, factsOf } from "../lib/facts";
import { keepWebcamBox, type ScanResult, scanMovie } from "../lib/scan";

interface ScanFlags {
    again?: boolean;
    matte?: boolean;
    maxLoad: string;
    keepWebcam?: boolean;
    cutout?: boolean;
    json?: boolean;
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const boxText = (box: Box) =>
    `x ${percent(box.x)}, y ${percent(box.y)}, ${percent(box.width)} wide, ${percent(box.height)} high`;

function pictureText({ facts, native }: ScanResult): string {
    const webcams = factsOf(facts, "webcam-box");
    const heads = factsOf(facts, "head").length;
    const seen =
        native?.frames && native.framesWithHead !== undefined
            ? `a head in ${native.framesWithHead} of ${native.frames} frames`
            : `${heads} heads`;

    if (webcams.length > 0) {
        const spans = webcams.map(
            (fact) => `${fact.fromSec.toFixed(1)} to ${fact.toSec.toFixed(1)} s: ${boxText(fact.box)}`
        );
        return `Webcam window ${spans.join("; ")} (${seen})`;
    }

    return heads > 0
        ? `No webcam window: the person fills the picture or has no frame around them (${seen})`
        : "No webcam window and no head";
}

function matteText({ facts, matte }: ScanResult): string {
    const steady = factsOf(facts, "matte").map((fact) => `${fact.fromSec.toFixed(1)} to ${fact.toSec.toFixed(1)} s`);

    if (!matte) {
        return "Cut-out: nobody fills the webcam window or the picture";
    }

    return `Cut-out of the person: ${steady.length > 0 ? `holds still at ${steady.join(", ")}` : "flickers everywhere, so no effect uses it"} (edge ${matte.flicker.model.toFixed(1)} -> ${matte.flicker.held.toFixed(1)} of 255)`;
}

function cutoutText({ verdict, png, atSec, reasons }: Cover): string {
    if (verdict === "show") {
        return `Still of the person at ${atSec?.toFixed(1)} s: ${png}`;
    }

    return `No still of the person for the card. ${reasons.join(" ")}${png ? ` (${png})` : ""}`;
}

function soundText({ facts, music }: ScanResult): string[] {
    const [voice] = factsOf(facts, "voice");
    const percentOf = (value: number) => `${Math.round(value * 100)}%`;
    return [
        ...(voice
            ? [
                  `Voice without the music: ${voice.file} (music ${percentOf(voice.music.before)} -> ${percentOf(voice.music.after)}, speech ${percentOf(voice.speech.before)} -> ${percentOf(voice.speech.after)})`,
              ]
            : []),
        ...(music ? [`Music of the edit: ${music.beats.length} beats in ${music.file}`] : []),
    ];
}

function printScan(result: ScanResult): void {
    const { facts, ran, skipped, failed, native } = result;
    const table = createBoxTable(["SENSOR", "FACTS", "STATE"]);
    const counts = new Map<string, number>();

    for (const fact of facts.facts) {
        counts.set(fact.kind, (counts.get(fact.kind) ?? 0) + 1);
    }

    for (const [kind, count] of counts) {
        table.push([kind, String(count), ""]);
    }

    for (const { id, needs } of skipped) {
        table.push([id, "", `needs a ${needs}`]);
    }

    for (const { sensor, error } of failed) {
        table.push([sensor, "", `gave up, scan again: ${error}`]);
    }

    out.println(table.toString());
    out.println(pictureText(result));

    if (ran.includes("matte")) {
        out.println(matteText(result));
    }

    for (const line of soundText(result)) {
        out.println(line);
    }

    out.println(
        ran.length === 0
            ? "Every sensor has seen this clip. Use --again to scan it once more."
            : `Scanned: ${ran.join(", ")}${native ? ` (${native.seconds.toFixed(1)} s in the app)` : ""}`
    );
}

async function rememberWebcam({ newWebcamBox, streamer }: ScanResult, flags: ScanFlags): Promise<void> {
    if (!newWebcamBox || !streamer) {
        return;
    }

    let keep = flags.keepWebcam ?? false;

    if (!keep && !flags.json && isInteractive()) {
        keep = await p.confirm({
            message: `Is this the webcam of ${streamer.slug} (${boxText(newWebcamBox)})? Later clips look there first.`,
        });
    }

    if (keep) {
        keepWebcamBox(streamer, newWebcamBox);
    }
}

export function registerScanCommand(program: Command): void {
    program
        .command("scan <clip>")
        .description(
            "find the webcam, heads, words, sounds, beats and chat spikes of a clip (a clip id or a movie file)"
        )
        .option("--again", "run every sensor again, also the ones that have seen this clip")
        .option(
            "--max-load <percent>",
            "rest between frames so that the scan works at most this share of the time",
            "100"
        )
        .option("--matte", "also cut the person out of every frame, for a word behind them (about as long as the clip)")
        .option("--cutout", "also cut the person out of the best frame, for the card of the clip")
        .option("--keep-webcam", "remember the webcam window for the streamer without asking")
        .option("--json", "print the facts as JSON")
        .action(async (value: string, flags: ScanFlags) => {
            const maxLoad = Number(flags.maxLoad);

            if (!(maxLoad >= 5 && maxLoad <= 100)) {
                throw new Error(`--max-load "${flags.maxLoad}" is not a percentage from 5 to 100`);
            }

            const result = await withInterrupt(
                (signal) =>
                    scanMovie({
                        movie: movieOf(value),
                        again: flags.again,
                        matte: flags.matte,
                        maxLoad,
                        onProgress: (done) => logger.info(`scan ${done}%`),
                        signal,
                    }),
                { handleTermination: true }
            );
            await rememberWebcam(result, flags);
            const cutout = flags.cutout
                ? await withInterrupt((signal) => makeCover(result.facts.movie, { maxLoad, signal }), {
                      handleTermination: true,
                  })
                : null;

            if (flags.json || isQuietOutput("text")) {
                out.result(cutout ? { ...result.facts, cutout } : result.facts);
                return;
            }

            printScan(result);

            if (cutout) {
                out.println(cutoutText(cutout));
            }
        });
}
