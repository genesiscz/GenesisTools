import { formatBytes, formatDuration } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";

export interface DownloadProgress {
    /** `download`: `done` of `total` units are on disk. `join`: every part is there and ffmpeg writes the file. */
    phase: "download" | "join";
    unit: "parts" | "chat seconds";
    done: number;
    total: number;
    /** Units an earlier run had saved. */
    resumed: number;
    /** What is saved, and how fast this run saves it. */
    bytes: number;
    bytesPerSec: number;
    etaSec: number | null;
}

/** A progress line at most this often, so a fast download does not flood the reader. */
const MIN_GAP_MS = 500;

/** Counts one run's progress; `add` reports it, at most twice a second and always at the end. */
export function progressCounter({
    unit,
    total,
    resumed,
    resumedBytes,
    report,
}: {
    unit: DownloadProgress["unit"];
    total: number;
    resumed: number;
    resumedBytes: number;
    report?: (progress: DownloadProgress) => void;
}) {
    const startedAt = performance.now();
    let done = resumed;
    let bytes = resumedBytes;
    let reportedAt = Number.NEGATIVE_INFINITY;

    const snapshot = (phase: DownloadProgress["phase"]): DownloadProgress => {
        const seconds = Math.max(0.001, (performance.now() - startedAt) / 1000);
        const perSec = (done - resumed) / seconds;
        return {
            phase,
            unit,
            done,
            total,
            resumed,
            bytes,
            bytesPerSec: Math.round((bytes - resumedBytes) / seconds),
            etaSec: phase === "join" || perSec === 0 ? null : Math.round((total - done) / perSec),
        };
    };

    return {
        add(units: number, size: number): void {
            done += units;
            bytes += size;

            if (done >= total || performance.now() - reportedAt >= MIN_GAP_MS) {
                reportedAt = performance.now();
                report?.(snapshot("download"));
            }
        },
        joining(): void {
            report?.(snapshot("join"));
        },
    };
}

function describe(progress: DownloadProgress): string {
    if (progress.phase === "join") {
        return `Joining ${progress.done} parts (${formatBytes(progress.bytes)})`;
    }

    const share = Math.floor((progress.done / Math.max(1, progress.total)) * 100);
    const eta = progress.etaSec === null ? "" : `, ${formatDuration(progress.etaSec, "s")} left`;
    return `${share}% (${progress.done}/${progress.total} ${progress.unit}), ${formatBytes(progress.bytes)} at ${formatBytes(progress.bytesPerSec)}/s${eta}`;
}

/** The same for the recording of a running stream, which has no total. */
export function liveProgressReporter({ title, json, progress }: { title: string; json: boolean; progress: boolean }) {
    const spinner = json ? null : out.spinner();
    spinner?.start(title);
    return {
        report(event: { doneToSec: number; messages: number }): void {
            if (spinner) {
                const upTo = formatDuration(event.doneToSec, "s");
                spinner.message(`${title}: ${event.messages} messages up to ${upTo}`);
            } else if (progress) {
                process.stderr.write(`${SafeJSON.stringify({ type: "progress", ...event })}\n`);
            }
        },
        stop(message: string): void {
            spinner?.stop(message);
        },
    };
}

/**
 * How a long download reports while it runs: a spinner line for a person; with `--json --progress` one JSON line per
 * step on stderr, so stdout stays one document; nothing with `--json` alone.
 */
export function progressReporter({ title, json, progress }: { title: string; json: boolean; progress: boolean }) {
    const spinner = json ? null : out.spinner();
    spinner?.start(title);
    return {
        report(event: DownloadProgress): void {
            if (spinner) {
                spinner.message(`${title}: ${describe(event)}`);
            } else if (progress) {
                process.stderr.write(`${SafeJSON.stringify({ type: "progress", ...event })}\n`);
            }
        },
        stop(message: string): void {
            spinner?.stop(message);
        },
    };
}
