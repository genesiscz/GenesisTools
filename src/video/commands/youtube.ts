import { parseNonNegativeInt } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { formatBytes } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import type { Command } from "commander";
import { downloadYoutube, type YoutubeDownloadEvent } from "../lib/youtube/download";
import type { TrackKind, TrackProgress } from "../lib/youtube/plan";

interface DownloadFlags {
    outDir?: string;
    quality: string;
    fragments: string;
    fromStart: boolean;
    maxHours: string;
    progressEvery: string;
    json?: boolean;
}

function describeTrack(kind: TrackKind, progress: TrackProgress | undefined): string {
    if (!progress) {
        return `${kind} waiting`;
    }

    const total = progress.fragments?.total;
    const fragments = progress.fragments
        ? ` (fragment ${progress.fragments.done}${total === null || total === undefined ? "" : `/${total}`})`
        : "";
    const share = progress.percent === null ? "" : ` ${progress.percent.toFixed(1)}%`;
    return `${kind}${share}${fragments}`;
}

type Spinner = ReturnType<typeof out.spinner>;

/** Shows the download's events: the progress on one spinner line that updates in place, the rest as log lines. */
function eventPrinter(spinner: Spinner | null): (event: YoutubeDownloadEvent) => void {
    return (event) => {
        if (event.kind === "started") {
            const { meta, fromStart } = event;
            const start = fromStart ? ", taken from its start" : "";
            out.log.info(
                escapeTerminalControls(`${meta.channel}: ${meta.title} [${meta.id}] is ${meta.liveStatus}${start}`)
            );
            out.log.info(`Saving to ${event.file}`);
            spinner?.start("Starting the video and the audio download");
        } else if (event.kind === "already-downloaded") {
            out.log.info(`Already downloaded: ${event.file}`);
        } else if (event.kind === "progress") {
            spinner?.message(`${describeTrack("video", event.video)} | ${describeTrack("audio", event.audio)}`);
        } else {
            spinner?.message("Both tracks are complete. Joining them without re-encoding.");
        }
    };
}

export function registerYoutubeCommands(program: Command): void {
    const youtube = program
        .command("youtube")
        .description("Download a YouTube video or a live stream, from its first second");

    youtube
        .command("download <url>")
        .description(
            "Download a YouTube video, a live stream or the replay of one. Video and audio download at the same time, then are joined without re-encoding. A live stream is taken from its start and followed until it ends. Run it again with the same --out-dir and options to resume. Another --quality, or --no-from-start on a live stream or its replay, gets a file of its own."
        )
        .option("--out-dir <dir>", "Folder for the result (default: ~/Downloads/yt-<id>)")
        .option("--quality <value>", "best (default) or a height such as 720", "best")
        .option("--fragments <n>", "Fragments fetched at once for each track", "8")
        .option("--no-from-start", "Follow a live stream from now on instead of from its first second")
        .option("--max-hours <n>", "Stop after this many hours, so a stream that never ends cannot run forever", "12")
        .option("--progress-every <seconds>", "How often the progress line updates", "1")
        .option("--json", "Print the result as JSON")
        .action(async (url: string, flags: DownloadFlags) => {
            await withInterrupt(
                async (signal) => {
                    const spinner = flags.json ? null : out.spinner();

                    try {
                        const result = await downloadYoutube({
                            url,
                            options: {
                                outDir: flags.outDir,
                                quality: flags.quality,
                                fragments: parseNonNegativeInt(flags.fragments, "--fragments"),
                                fromStart: flags.fromStart,
                                maxHours: parseNonNegativeInt(flags.maxHours, "--max-hours"),
                                progressEveryMs: parseNonNegativeInt(flags.progressEvery, "--progress-every") * 1000,
                            },
                            signal,
                            onEvent: eventPrinter(spinner),
                        });
                        const length =
                            result.durationSec === null ? "unknown length" : `${Math.round(result.durationSec)} s`;
                        spinner?.stop(`Saved ${result.file} (${formatBytes(result.bytes)}, ${length})`);

                        for (const [kind, missing] of Object.entries(result.holes)) {
                            if (missing.length > 0) {
                                out.log.warn(
                                    `The ${kind} track misses fragment${missing.length === 1 ? "" : "s"} ${missing.join(", ")} in the middle: yt-dlp could not get ${missing.length === 1 ? "it" : "them"}. The parts stay in ${result.keptParts}.`
                                );
                            }
                        }

                        out.result(flags.json ? SafeJSON.stringify(result, null, 2) : result.file);
                    } catch (error) {
                        spinner?.stop("Failed.");
                        logger.debug({ error }, "YouTube download failed");
                        out.log.error(escapeTerminalControls(error instanceof Error ? error.message : String(error)));
                        process.exitCode = 1;
                    }
                },
                { handleTermination: true }
            );
        });
}
