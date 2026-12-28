import type { Actor } from "../decision";
import type { Job, JobKind } from "./protocol";

export interface JobContext {
    /** Who asked for it, for what it asks for itself. */
    by: Actor;
    /** The job's own number, for a run that asks for a turn before each of its steps. */
    id: string;
    signal: AbortSignal;
    progress(fraction: number | null, message?: string): void;
}

export type JobRunner = (context: JobContext) => Promise<Job["result"]>;

/** A site or an account said when to ask again. The job waits for that time, and with it every job of that account. */
export class HeldError extends Error {
    constructor(
        message: string,
        readonly until: Date
    ) {
        super(message);
        this.name = "HeldError";
    }
}

/** What does each kind of job, and the few that live only in this process. */
export class JobRunners {
    private readonly kinds = new Map<JobKind, (params: unknown, context: JobContext) => Promise<Job["result"]>>();
    private readonly clicked = new Map<string, JobRunner>();

    set(kind: JobKind, run: (params: unknown, context: JobContext) => Promise<Job["result"]>): void {
        this.kinds.set(kind, run);
    }

    keep(id: string, run: JobRunner): void {
        this.clicked.set(id, run);
    }

    forget(id: string): void {
        this.clicked.delete(id);
    }

    async run({ id, kind }: Job, params: unknown, context: JobContext): Promise<Job["result"]> {
        const clicked = this.clicked.get(id);

        if (clicked) {
            return clicked(context);
        }

        const run = this.kinds.get(kind);

        if (!run) {
            throw new Error(`This version of the app cannot do "${kind}"`);
        }

        return run(params, context);
    }
}
