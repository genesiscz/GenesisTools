/** Where a long call is: `done` of `total` of the step that `message` names. */
export interface ProgressEvent {
    message: string;
    done: number;
    total: number;
}

export type ProgressListener = (event: ProgressEvent) => void;

/** The whole percent of a step, 0 when its size is not known yet. */
export function percentOf({ done, total }: Pick<ProgressEvent, "done" | "total">): number {
    return total > 0 ? Math.floor(Math.min(1, Math.max(0, done / total)) * 100) : 0;
}

/** Passes an event on only when its step or its tens of percent changed, so a listener that costs something is not flooded. */
export function byTenPercent(listener: ProgressListener): ProgressListener {
    let last = "";

    return (event) => {
        const key = `${event.message}:${Math.floor(percentOf(event) / 10)}`;

        if (key !== last) {
            last = key;
            listener(event);
        }
    };
}
