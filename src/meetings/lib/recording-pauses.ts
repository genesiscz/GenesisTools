import type { RecordingBlock } from "@genesiscz/utils/meetings/record";
import { formatClock } from "@genesiscz/utils/transcribe/clock";

const causes = {
    cli: "the command line",
    window: "the recorder window",
    agent: "an agent",
    control: "a recorder control",
    unknown: "an unknown source",
} as const;
export type ScreenPause = {
    from: string;
    to?: string;
    seconds: number;
    cause: keyof typeof causes;
    active: boolean;
    summary: string;
};

/** A pause belongs to screen capture. A transcript or a separately recorded
 * audio track may continue through it. Never extend a stopped gap to now. */
export function screenPauses(recording: RecordingBlock | undefined, now: number): ScreenPause[] {
    const spans = recording?.spans ?? [];
    return spans.flatMap((span, i): ScreenPause[] => {
        if (span.stopReason !== "paused" || !span.to) {
            return [];
        }
        const next = spans[i + 1];
        const active = !next && recording?.status === "paused" && !recording.stoppedAt;
        const to = next?.from ?? recording?.stoppedAt;
        const duration = (active ? now : to ? Date.parse(to) : NaN) - Date.parse(span.to);
        if (!Number.isFinite(duration) || duration < 0) {
            return [];
        }
        const seconds = Math.floor(duration / 1000);
        const reason = span.pauseCause;
        const cause =
            reason === "window" || reason === "cli" || reason === "agent" || reason === "control" ? reason : "unknown";
        const summary = `Screen capture ${active ? "has been paused" : "was paused"} for ${formatClock(seconds)} by ${causes[cause]}.`;
        return [{ from: span.to, ...(to ? { to } : {}), seconds, active, cause, summary }];
    });
}
