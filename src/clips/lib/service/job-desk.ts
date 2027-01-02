import { CLIP_PLATFORMS } from "../channels";
import { siteMayHaveIt } from "../publishers/reach";
import { WorkRegister } from "../work-register";
import type { Wait } from "./areas/job/protocol";
import { POST_JOBS } from "./job-rules";
import { isOpen, type JobStore, type SavedJob } from "./job-store";
import type { Job } from "./protocol";
import type { Ask, MacNow } from "./queue-rules";

const SOON_MS = 5 * 60_000;
export const STOPPING = "Stopping…";

/** Why a running job is being stopped. */
export type Stop = "cancel" | "room" | "stuck" | "service" | "all";

/** The site may have this post already, so nobody cuts it: only its answer would be lost. Before that nothing is public. */
export function isOnItsWay({ saved }: Live): boolean {
    const { kind, target } = saved.job;
    const platform = CLIP_PLATFORMS.find((item) => item === target.url);
    return POST_JOBS.has(kind) && target.clipId && platform ? siteMayHaveIt(target.clipId, platform) : false;
}

export interface Live {
    saved: SavedJob;
    ask: Ask;
    abort: AbortController;
    stop: Stop | null;
    wroteAt: number;
}

export interface DeskParts {
    store: JobStore;
    mac: () => Promise<MacNow>;
    onChange?: (job: Job) => void;
    /** What to throw away of a job whose program was killed: a half file. */
    clean?: (saved: SavedJob) => void;
    siteOf?: (saved: SavedJob) => string | null;
    /** Everything that works for the clips in this process, also beside the jobs. */
    register?: WorkRegister;
    /** After so long a job that found no room on the disk is tried again. Only a try shows whether there is room. */
    roomAgainMs?: number;
}

/** The jobs as they stand on the disk, with the running ones as they are now. Everybody reads and writes them here. */
export class JobDesk {
    protected readonly live = new Map<string, Live>();
    protected waits: ReadonlyMap<string, Wait> = new Map();
    protected seen: MacNow | null = null;
    protected pause: boolean | null = null;
    readonly register: WorkRegister;
    /** Somebody in this process who waits for a job. */
    protected readonly told = new Set<() => void>();

    constructor(protected readonly parts: DeskParts) {
        this.register = parts.register ?? new WorkRegister();
    }

    list(): Job[] {
        return this.saved().map(({ job }) => this.shown(job));
    }

    /**
     * A job as a window reads it. One that waits says why, wherever it is shown: a page that knows only "queued" said
     * "Cutting" for as long as all work was stopped. A run between two steps works no more than a job in the line.
     */
    shown(job: Job): Job {
        const wait = job.state === "queued" || job.state === "running" ? this.waits.get(job.id) : undefined;
        return wait ? { ...job, state: "queued", message: wait.say } : job;
    }

    /** Every job as the disk has it, and the running ones as they are now. */
    saved(): SavedJob[] {
        return this.parts.store.list().map((saved) => this.live.get(saved.job.id)?.saved ?? saved);
    }

    /** Nothing is open. */
    idle(): boolean {
        return !this.parts.store.list().some(isOpen);
    }

    /** Something waits for nothing but its turn or a few minutes, so an end of the service would only delay it. */
    canGoOn(): boolean {
        const soon = (saved: SavedJob) => {
            const wait = this.waits.get(saved.job.id);
            return (
                !wait || wait.code === "turn" || (wait.until !== null && Date.parse(wait.until) - Date.now() < SOON_MS)
            );
        };
        return this.parts.store.list().some((saved) => isOpen(saved) && soon(saved));
    }

    /** Something runs in this process, so it must not end now. What only waits is on the disk for the next one. */
    busy(): boolean {
        return this.live.size > 0;
    }

    /** After "Stop all": something has not ended yet, a job or what a page asked for. */
    isStopping(): boolean {
        return this.ending().stopping.length > 0 || this.register.isStopping();
    }

    /** After "Stop all": jobs whose programs still end, and posts that go on because they were sent already. */
    ending(): { stopping: SavedJob[]; onTheWay: SavedJob[] } {
        const live = [...this.live.values()];
        return {
            stopping: live.filter(({ stop }) => stop === "all").map(({ saved }) => saved),
            onTheWay: live.filter(isOnItsWay).map(({ saved }) => saved),
        };
    }

    /**
     * "Stop all". He wants quiet now: his Mac is hot, or he is in a call. Every step ends as with Stop on one job, and a
     * program that does not end by itself is ended hard. What is finished stays, and the job goes on from there. Nothing
     * of this writes to the disk before it has stopped, because a full disk is a reason to press it.
     */
    stopAll(): void {
        this.pauseSeen(true);
        this.stopJobs();
        this.register.stopAll();
    }

    /** The next look says the same, but a window that asks now must not read the old state. */
    private pauseSeen(paused: boolean): void {
        this.seen = this.seen && { ...this.seen, paused };
    }

    /**
     * What he pressed counts from now on, also while the settings do not say it yet: a look with facts from a second ago
     * would start again what "Stop all" has just ended. Null: the settings say it.
     */
    pressed(paused: boolean | null): void {
        this.pause = paused;

        if (paused !== null) {
            this.pauseSeen(paused);
        }
    }

    protected stopJobs(): void {
        for (const live of this.live.values()) {
            if (live.stop || isOnItsWay(live)) {
                continue;
            }

            live.stop = "all";
            live.saved = { ...live.saved, job: { ...live.saved.job, progress: null, message: STOPPING } };
            this.publish(live.saved.job);
            live.abort.abort();
        }
    }

    /** What waits and why, computed at the last look. */
    waitOf = (id: string): Wait | null => this.waits.get(id) ?? null;

    /** The Mac as the last look saw it; null before the first one. */
    macSeen = (): MacNow | null => this.seen;

    /** A person still works on this clip, so the export that nobody waits for starts later. */
    putOffExport(clipId: string, until: Date): void {
        for (const { job, idle } of this.parts.store.list()) {
            if (idle && job.kind === "clip.export" && job.state === "queued" && job.target.clipId === clipId) {
                this.parts.store.change(job.id, () => ({ notBefore: until.toISOString() }));
            }
        }
    }

    protected publish(job: Job): void {
        this.parts.onChange?.({ ...this.shown(job) });

        for (const look of [...this.told]) {
            look();
        }
    }

    /** What the last look found. A job that waits for another reason now tells the windows. */
    protected nowWaits(waits: ReadonlyMap<string, Wait>): void {
        const before = this.waits;
        this.waits = waits;

        for (const { job } of this.saved()) {
            if (waits.has(job.id) && waits.get(job.id)?.say !== before.get(job.id)?.say) {
                this.publish(job);
            }
        }
    }

    protected write(live: Live, change: Partial<SavedJob>): void {
        const saved = this.parts.store.change(live.saved.job.id, () => change);
        live.saved = saved ?? { ...live.saved, ...change };
        live.wroteAt = Date.now();
        this.publish(live.saved.job);
    }

    protected end(
        id: string,
        state: Job["state"],
        message: string | null,
        more: Partial<SavedJob> = {}
    ): Job | undefined {
        const live = this.live.get(id)?.saved.job;
        const saved = this.parts.store.change(id, ({ job }) => ({
            ...more,
            job: { ...job, ...(live ? { progress: live.progress } : {}), ...more.job, state, message },
        }));

        if (saved) {
            this.publish(saved.job);
        }

        return saved?.job;
    }
}
