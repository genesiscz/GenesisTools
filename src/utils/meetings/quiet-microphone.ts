import type { AudioLevelBlock } from "../screen-recorder/audio-levels";
import type { QuietSpan } from "./record";

const WINDOW_MS = 5_000;
/** 4 of the 5 seconds must be measured: the rest was muted, paused or lost. */
const MIN_BLOCKS = 40;
/** Speech goes up and down inside a window by this much; a fan, a hiss and silence do not. */
const SPEECH_RANGE_DB = 15;
/** Above this the call speaks, and the microphone may only hear its loudspeaker. */
const CALL_SILENT_DB = -60;
const DROP_DB = 20;
const QUIET_MS = 120_000;
/** One minute of the quiet stretch must be speech, so a few far noises in a silent room are no quiet speech. */
const QUIET_WINDOWS = 12;
/** A cough or a door in two minutes of quiet speech does not end it; a third loud window does. */
const LOUD_WINDOWS = 2;
/** Two minutes of speech tell what is usual, and the last twenty minutes of it count. */
const USUAL_WINDOWS = 24;
const USUAL_MEMORY = 240;
/** After this long without a measured window a stretch does not go on. */
const LONGEST_HOLE_MS = 60_000;

/** A level of 0 is a measured silence; only null says that nothing was measured. */
const SILENCE_DB = -120;
const dbfs = (rms: number) => (rms > 0 ? 20 * Math.log10(rms) : SILENCE_DB);

function percentile(values: readonly number[], share: number): number {
    const sorted = values.toSorted((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!;
}

interface QuietWindow {
    fromMs: number;
    level: number;
}

/**
 * Finds a microphone that hears the person far quieter than before: they walked away from it, or they speak into
 * another device. It compares speech with the same microphone's own usual speech, so a microphone that is quiet from the
 * start is not found, and neither is a person who only listens.
 *
 * Measured 2026-12-22 on recordings of 30 to 180 minutes: see `docs/adr/0124-meetings-the-microphone-follows-the-call.md`.
 */
export class QuietMicrophone {
    private readonly usual = new Map<string, number[]>();
    private window?: { index: number; mic: number[]; call: number[]; input: string };
    private quiet: QuietWindow[] = [];
    /** The windows as loud as usual since the stretch began. */
    private loud: number[] = [];
    private input = "";
    /** The end of the span as it was last given out. */
    private reportedTo?: number;

    /** One 100 ms block; `mic` null while it is muted. Answers a span when it is long enough, and again when it ended. */
    observe(block: AudioLevelBlock): QuietSpan | undefined {
        const index = Math.floor(block.atMs / WINDOW_MS);
        const input = block.input ?? "";
        let found: QuietSpan | undefined;

        if (this.window && (this.window.index !== index || this.window.input !== input)) {
            found = this.close(this.window);
            this.window = undefined;
        }

        this.window ??= { index, mic: [], call: [], input };
        // A call level nobody measured (muted, or no samples) is not a silent call, so such a block tells nothing.
        if (block.mic !== null && block.system !== null) {
            this.window.mic.push(dbfs(block.mic));
            this.window.call.push(dbfs(block.system));
        }

        return found;
    }

    /** The recording ended: the span that is still open, when it grew since it was given out. */
    end(): QuietSpan | undefined {
        const found = this.window && this.close(this.window);
        this.window = undefined;
        return this.finish() ?? found;
    }

    private close(window: NonNullable<QuietMicrophone["window"]>): QuietSpan | undefined {
        if (window.mic.length < MIN_BLOCKS) {
            return undefined;
        }

        const fromMs = window.index * WINDOW_MS;
        const last = this.quiet.at(-1);
        const ended =
            window.input !== this.input || (last && fromMs - last.fromMs > LONGEST_HOLE_MS) ? this.finish() : undefined;
        this.input = window.input;
        const level = percentile(window.mic, 0.9);
        const isSpeech =
            level - percentile(window.mic, 0.1) >= SPEECH_RANGE_DB && percentile(window.call, 0.9) < CALL_SILENT_DB;
        const usual = this.usual.get(window.input) ?? [];
        const isKnown = usual.length >= USUAL_WINDOWS;

        if (isKnown && level <= percentile(usual, 0.5) - DROP_DB) {
            if (isSpeech) {
                // The loud windows from before the stretch are its baseline, not interruptions of it.
                if (this.quiet.length === 0) {
                    this.loud = [];
                }

                this.quiet.push({ fromMs, level });
            }

            return ended ?? (this.reportedTo === undefined && this.isLong() ? this.span() : undefined);
        }

        if (isSpeech) {
            this.usual.set(window.input, [...usual, level].slice(-USUAL_MEMORY));
        }

        // It counts also while the call speaks: a doubt is no quiet microphone.
        this.loud = [...this.loud.filter((at) => fromMs - at < QUIET_MS), fromMs];
        return ended ?? (this.loud.length > LOUD_WINDOWS ? this.finish() : undefined);
    }

    private isLong(): boolean {
        const [first, last] = [this.quiet[0], this.quiet.at(-1)];
        return (
            first !== undefined &&
            last !== undefined &&
            this.quiet.length >= QUIET_WINDOWS &&
            last.fromMs + WINDOW_MS - first.fromMs >= QUIET_MS
        );
    }

    private span(): QuietSpan {
        const toMs = this.quiet.at(-1)!.fromMs + WINDOW_MS;
        this.reportedTo = toMs;
        const usual = percentile(this.usual.get(this.input) ?? [0], 0.5);
        return {
            from: new Date(this.quiet[0]!.fromMs).toISOString(),
            to: new Date(toMs).toISOString(),
            dropDb: Math.round(
                usual -
                    percentile(
                        this.quiet.map(({ level }) => level),
                        0.5
                    )
            ),
            ...(this.input ? { microphone: this.input } : {}),
        };
    }

    private finish(): QuietSpan | undefined {
        const last = this.quiet.at(-1);
        const grew = this.reportedTo !== undefined && last && last.fromMs + WINDOW_MS > this.reportedTo;
        const span = grew ? this.span() : undefined;
        this.quiet = [];
        this.loud = [];
        this.reportedTo = undefined;
        return span;
    }
}

/** The one notice of a recording. */
export function quietMicrophoneText({ dropDb, microphone }: QuietSpan): { title: string; message: string } {
    return {
        title: "The microphone of this Mac hears you very quietly.",
        message: `Your voice is about ${dropDb} dB under its usual level for two minutes.${microphone ? ` The recording uses "${microphone}".` : ""}`,
    };
}
