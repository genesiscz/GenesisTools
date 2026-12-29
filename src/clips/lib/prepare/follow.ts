import type { PrepareDeps, StepContext } from "./live";
import { isReadyClip, type PrepareFile, type PrepareRun, type PrepareStep, STEPS_THAT_COUNT } from "./state";
import { missingWords } from "./words";

/** Runs one step of heavy work. The command runs it at once; the service puts it into its queue. */
export type Gate = <T>(
    what: { step: PrepareStep; label: string; sourceId: string | null; clipId: string | null },
    work: (context: StepContext) => Promise<T>
) => Promise<T>;

export interface PrepareOptions {
    id?: string;
    deps: PrepareDeps;
    gate: Gate;
    onRun?: (run: PrepareRun) => void;
    signal: AbortSignal;
}

export const LABELS: Record<PrepareStep, string> = {
    resolve: "Looking for the recording",
    chat: "Loading the chat",
    find: "Finding the moments",
    choose: "Choosing the best moments",
    words: "Writing down what he says",
    cut: "Loading the clip",
    scan: "Looking for faces, texts and sounds",
    propose: "Choosing the effects",
    titles: "Writing the title and the hooks",
    preview: "Drawing the preview",
    cutout: "Cutting out his head",
};

export const now = () => new Date().toISOString();

/** What a saved source says about its last run, and the row that a live one starts from. */
export function runOf(file: PrepareFile, id = file.source.id): PrepareRun {
    const failed = file.clips.filter((clip) => STEPS_THAT_COUNT.some((step) => clip.steps[step].state === "failed"));
    const left = file.clips.some((clip) => STEPS_THAT_COUNT.some((step) => clip.steps[step].state === "waiting"));
    return {
        id,
        source: file.source.from,
        sourceId: file.source.id,
        title: file.source.title,
        streamer: file.source.streamer,
        state: left && failed.length === 0 ? "stopped" : "finished",
        step: null,
        clipId: null,
        clip: null,
        clips: file.clips.length,
        ready: file.clips.filter(isReadyClip).length,
        failed: failed.length,
        message: file.note,
        details: null,
        words: missingWords(file),
        updatedAt: file.updatedAt,
    };
}

/** A run of which nothing is known yet. */
export const newRun = (id: string, source: string): PrepareRun => ({
    id,
    source,
    sourceId: null,
    title: null,
    streamer: null,
    state: "running",
    step: null,
    clipId: null,
    clip: null,
    clips: 0,
    ready: 0,
    failed: 0,
    message: null,
    details: null,
    words: null,
    updatedAt: now(),
});

export class Follower {
    row: PrepareRun;

    constructor(
        source: string,
        private readonly options: PrepareOptions
    ) {
        this.row = newRun(options.id ?? `prepare-${process.pid}`, source);
    }

    say(change: Partial<PrepareRun>): PrepareRun {
        this.row = { ...this.row, ...change, updatedAt: now() };
        this.options.onRun?.({ ...this.row });
        return this.row;
    }

    saw(file: PrepareFile): void {
        const { clips, ready, failed, title, streamer, sourceId } = runOf(file);
        this.row = { ...this.row, clips, ready, failed, title, streamer, sourceId };
    }

    step<T>(
        step: PrepareStep,
        clip: { index: number; id: string | null } | null,
        work: (context: StepContext) => Promise<T>
    ): Promise<T> {
        this.say({ step, clipId: clip?.id ?? null, clip: clip ? clip.index + 1 : null, message: LABELS[step] });
        const what = { step, label: LABELS[step], sourceId: this.row.sourceId, clipId: clip?.id ?? null };
        return this.options.gate(what, work);
    }
}
