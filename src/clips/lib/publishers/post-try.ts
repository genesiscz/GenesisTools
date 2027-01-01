import { changePost, type PostRecord, readPost } from "./post-record";
import { mayBeThere, reachOf } from "./reach";
import type { Platform, Reach } from "./types";

/** A person ended this post, or another run has it now. What stands in the record is the truth, and nothing is written over it. */
export class PostEndedError extends Error {}

/** "Stop all" came before the site could have the post. */
export class AllStoppedError extends Error {}

export interface TryPlace {
    clipId: string;
    platform: Platform;
}

/**
 * The hand of one run on the record of its post. Up to the last request a person can still end the post, so each step asks
 * the record on the disk, and the last request is written down in the same step that asks. So "Cancelled" is never said
 * of a post that goes out: either the person's word was there first and the run ends, or the run was first and the person
 * hears that it is too late.
 */
export class PostTry {
    private readonly id = crypto.randomUUID();
    private mine: PostRecord | null = null;

    constructor(
        private readonly place: TryPlace,
        /** The record when the person clicked, or when the clock took it. */
        private readonly before: PostRecord | null,
        private readonly run: { signal: AbortSignal; isStopped: () => Promise<boolean> }
    ) {}

    /** The record as this run wrote it last. */
    get record(): PostRecord {
        if (!this.mine) {
            throw new Error("This run has not opened its post yet");
        }

        return this.mine;
    }

    get isOpen(): boolean {
        return this.mine !== null;
    }

    get reach(): Reach {
        return this.mine ? reachOf(this.mine) : "nothing";
    }

    /** Asked before every request, as long as nothing can be public. */
    async wanted(): Promise<void> {
        if (mayBeThere(this.reach)) {
            return;
        }

        this.run.signal.throwIfAborted();
        this.assertMine(readPost(this.place.clipId, this.place.platform) ?? undefined);

        if (await this.run.isStopped()) {
            throw new AllStoppedError("You stopped all work before anything was sent.");
        }
    }

    /** Takes the post for this run. From here on the record says that it is sent now. */
    open(record: PostRecord): PostRecord {
        this.run.signal.throwIfAborted();
        this.mine = changePost(this.place, (now) => {
            this.assertMine(now);
            return { ...record, tryId: this.id, cancelledAt: null, stoppedAt: null };
        });
        return this.mine;
    }

    write(change: Partial<PostRecord>): PostRecord {
        this.mine = changePost(this.place, (now) => {
            this.assertMine(now);
            return { ...(now ?? this.record), ...change };
        });
        return this.mine;
    }

    /** Throws when a person ended the post since this run knows it, or when another run took it. */
    private assertMine(now: PostRecord | undefined): void {
        const known = this.mine ?? this.before;

        if (!now) {
            return;
        }

        if (this.mine && now.tryId !== this.id) {
            throw new PostEndedError("Another run has this post now");
        }

        // The site can have it, so nobody ended it: a person hears that it is too late.
        if (mayBeThere(reachOf(now)) && this.mine) {
            return;
        }

        const isEnded =
            now.cancelledAt !== (known?.cancelledAt ?? null) || now.stoppedAt !== (known?.stoppedAt ?? null);

        if (isEnded || (now.state === "published" && known?.state !== "published")) {
            throw new PostEndedError(now.message ?? "This post was ended");
        }
    }
}
