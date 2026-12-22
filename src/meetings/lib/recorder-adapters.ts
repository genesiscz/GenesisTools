import { existsSync, renameSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type {
    MeetingRecord,
    MeetingStore,
    QuietSpan,
    RecordingBlock,
    RecordingSpan,
    RecordingStopReason,
} from "@genesiscz/utils/meetings/record";
import { claimPidFile, clearPidFile } from "@genesiscz/utils/process/pidfile";
import type { RecordedMicrophone } from "@genesiscz/utils/screen-recorder/microphone";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";

/**
 * What the meetings recorder keeps that the shared capture session does not know about: the one recorder of a store
 * (its pid file), its state file, and the meeting record's recording block (spans, start, pause and resume). The
 * session (`@genesiscz/utils/screen-recorder/session`) captures; these say who runs it and what the meeting saw.
 */

const { log } = logger.scoped("meetings-recorder");

/**
 * Claims the store's one recorder. A claim whose owner is dead and a reused pid of another program are taken over, as
 * the daemon and chrome-devtools do; a live recorder's claim and this process's own are left as they are, and the
 * start fails, so one process never runs two meeting recordings. An empty or corrupt file follows the shared claim's
 * one rule (`EMPTY_HOLDER_GRACE_MS` in pidfile.ts).
 */
export async function claimRecorderPid(path: string): Promise<{ release: () => void }> {
    const claim = await claimPidFile(path, {
        reclaimable: (state) => state.status === "dead" || state.status === "foreign",
    });

    if (claim.status !== "claimed") {
        const owner = claim.status === "held" && "pid" in claim.state ? ` (pid ${claim.state.pid})` : "";
        throw new Error(`another recorder holds ${path}${owner}`);
    }

    return { release: () => clearPidFile(path) };
}

/** The running recorder's state (`recorder.json`), which becomes `recorder-last.json` when it ends. */
export class RecorderStateFile<T> {
    constructor(private readonly paths: { state: string; last: string }) {}

    save(state: T): void {
        atomicWriteFileSync(this.paths.state, SafeJSON.stringify(state, null, 2));
    }

    retire(): void {
        if (existsSync(this.paths.state)) {
            renameSync(this.paths.state, this.paths.last);
        }
    }
}

/** A dead recorder or a detached copy cannot keep extending its capture intervals. Closed history stays exact. */
export function interruptedRecording(recording: RecordingBlock, at: string): RecordingBlock {
    const close = <T extends RecordingSpan>(span: T) =>
        span.to
            ? span
            : {
                  ...span,
                  to: Date.parse(at) < Date.parse(span.from) ? span.from : at,
                  stopReason: "error" as const,
                  interrupted: true as const,
              };
    return {
        ...recording,
        status: "stopped",
        stopReason: "error",
        interrupted: true,
        stoppedAt: at,
        spans: recording.spans?.map(close),
        displaySpans: recording.displaySpans?.map(close),
    };
}

/** The meeting record's recording block as the recorder keeps it: the spans, and the start, pause and resume. */
export class RecordingRecord {
    readonly spans: RecordingSpan[];
    private statusWrites: Promise<void> = Promise.resolve();

    constructor(
        private readonly store: MeetingStore,
        private readonly meetingId: string,
        spans: readonly RecordingSpan[]
    ) {
        this.spans = [...spans];
    }

    update(change: string, mutate: (recording: RecordingBlock) => void): Promise<MeetingRecord> {
        return this.store.update(this.meetingId, { command: "record", change }, (current) => {
            const recording: RecordingBlock = { ...current.recording };
            mutate(recording);
            current.recording = recording;
        });
    }

    openSpan(): void {
        this.spans.push({ from: new Date().toISOString() });
    }

    /** `at`: when it was asked for; the running piece converts its frames after that. */
    closeSpan(stopReason: RecordingStopReason, at = new Date().toISOString(), pauseCause?: string): void {
        const open = this.spans.at(-1);

        if (open && !open.to) {
            open.to = Date.parse(at) < Date.parse(open.from) ? open.from : at;
            open.stopReason = stopReason === "interrupted" ? "error" : stopReason;
            if (stopReason === "paused" && pauseCause) {
                open.pauseCause = pauseCause;
            }
            if (stopReason === "interrupted") {
                open.interrupted = true;
            }
        }
    }

    /** The `record start` entry: the block starts over (status recording, no stop yet) with the spans so far. */
    async start(options: {
        startedAt: string;
        backend: string;
        displayPolicy: RecordingBlock["displayPolicy"];
        withoutScreen?: string;
        displaySpans?: RecordingBlock["displaySpans"];
    }) {
        await this.store.update(
            this.meetingId,
            {
                command: "record start",
                change: options.withoutScreen
                    ? `sound only; screen frames omitted: ${options.withoutScreen}`
                    : `display ${options.displayPolicy} (${options.backend})`,
            },
            (current) => {
                current.recording = {
                    ...current.recording,
                    // A restart keeps the first run's start: the record's totals and movie time 0 count from it.
                    startedAt: current.recording?.startedAt ?? options.startedAt,
                    backend: options.backend,
                    displayPolicy: options.displayPolicy,
                    ...(!options.withoutScreen ? { framesDir: "frames", ocr: "ocr.jsonl" } : {}),
                    status: "recording",
                    spans: this.spans,
                    ...(options.displaySpans ? { displaySpans: options.displaySpans } : {}),
                };
                delete current.recording.stoppedAt;
                delete current.recording.stopReason;
                // The last run's warning ("No frame was recorded") is not this run's; this run sets its own.
                if (options.withoutScreen) {
                    current.recording.warning = `Screen frames omitted: ${options.withoutScreen}`;
                } else {
                    delete current.recording.warning;
                }
                delete current.recording.ocrWarning;
            }
        );
    }

    /** Adds a marker of `marker.add` to the record at its wall time, beside the markers of earlier starts. */
    async addMarker(marker: { at: string; label: string }): Promise<void> {
        await this.update(`marker "${marker.label}"`, (recording) => {
            recording.markers = [...(recording.markers ?? []), { at: marker.at, label: marker.label }];
        });
    }

    /** Adds the microphone the recording uses from `row.at` on, in the background like a pause. */
    addMicrophone(row: RecordedMicrophone): void {
        this.inBackground(`microphone "${row.name}"`, (recording) => {
            recording.microphones = [...(recording.microphones ?? []), row];
        });
    }

    /** Adds a stretch of quiet speech; one that grew replaces its shorter self. */
    addQuietSpan(span: QuietSpan): void {
        this.inBackground("quiet microphone", (recording) => {
            recording.quietSpans = [...(recording.quietSpans ?? []).filter((one) => one.from !== span.from), span];
        });
    }

    /** Finalization waits for status/history writes before publishing the stopped record. */
    async settleStatuses(): Promise<void> {
        await this.statusWrites;
    }

    /** Writes the pause (or the resume) in the background; a failed write is logged, the recording goes on. */
    markStatus(status: "paused" | "recording"): void {
        const change = status === "paused" ? "paused" : "resumed";
        const spans = this.spans.map((span) => ({ ...span }));
        this.inBackground(change, (recording) => {
            recording.status = status;
            recording.spans = spans;
        });
    }

    private inBackground(change: string, mutate: (recording: RecordingBlock) => void): void {
        this.statusWrites = this.statusWrites
            .then(() => this.update(change, mutate))
            .then(() => undefined)
            .catch((err: unknown) => log.warn({ err }, `"${change}" not written to the record`));
    }
}
