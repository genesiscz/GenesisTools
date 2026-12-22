import { closeSync, fstatSync, openSync, readSync, type Stats } from "node:fs";
import { readPrefixMark } from "@genesiscz/utils/ai/transcripts/file-scan";
import { SafeJSON } from "@genesiscz/utils/json";
import { onReleaseMemory } from "@genesiscz/utils/process/release-memory";

export const CHUNK_BYTES = 8 * 1024 * 1024;
const IDLE_MS = 10 * 60_000;
/**
 * The most bytes one record may hold while it waits for its newline; a longer one makes the window unavailable. A
 * sub-agent's tool result reached 23.7 MB in a 2.2 GB session, so the bound leaves room for such a record.
 */
export const MAX_RECORD_BYTES = 64 * 1024 * 1024;

let scratch: Buffer | null = null;
onReleaseMemory("session-changes read buffer", () => {
    scratch = null;
});

/**
 * A read buffer of at least `bytes` (at most `CHUNK_BYTES` kept between calls), shared by the synchronous folds of
 * this folder: its content is valid until the next call. A caller that needs more grows its own copy.
 */
export function readBuffer(bytes: number): Buffer {
    if (!scratch || scratch.length < bytes) {
        scratch = Buffer.allocUnsafe(Math.max(bytes, Math.min(CHUNK_BYTES, scratch?.length ?? 0)));
    }

    return scratch;
}

export function changesCache<T>(name: string) {
    const entries = new Map<string, { used: number; state: T }>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sweep = () => {
        timer = undefined;
        for (const [key, entry] of entries) {
            if (entry.used < Date.now() - IDLE_MS) {
                entries.delete(key);
            }
        }
        if (entries.size) {
            timer = setTimeout(sweep, IDLE_MS / 4);
            timer.unref();
        }
    };
    onReleaseMemory(name, () => {
        entries.clear();
        clearTimeout(timer);
        timer = undefined;
    });
    return {
        delete: (key: string) => entries.delete(key),
        get(key: string, create: () => T): T {
            const state = entries.get(key)?.state ?? create();
            entries.delete(key);
            entries.set(key, { used: Date.now(), state });
            const oldest = entries.keys().next().value;
            if (entries.size > 2 && oldest !== undefined) {
                entries.delete(oldest);
            }
            if (!timer) {
                timer = setTimeout(sweep, IDLE_MS / 4);
                timer.unref();
            }
            return state;
        },
    };
}

export interface LineFold<T> {
    ino: number;
    consumed: number;
    start: number;
    mark: string;
    state: T;
    size: number;
    mtime: number;
    ctime: number;
}

/**
 * The same file as `facts` read, only longer: a live session appends while a window is read. A reader of bytes before
 * `facts.consumed` may go on, because those bytes were hashed when the facts were folded.
 */
export function grownGeneration(facts: LineFold<unknown>, stat: Stats): boolean {
    return facts.ino === stat.ino && stat.size >= facts.consumed && !sameGeneration(facts, stat);
}

/**
 * Where a period's window starts in a turn ledger: the last turn known to be before `since`. A turn without a start
 * time between it and the first timed turn of the period may belong to the period (the full computation computes it),
 * so the window holds it. Zero when no turn is known to be before the period.
 */
export function periodStartIndex(ledger: ReadonlyArray<{ at: number | null }>, since: number): number {
    const first = ledger.findIndex((entry) => entry.at !== null && entry.at >= since);
    const before = ledger
        .slice(0, first === -1 ? ledger.length : first)
        .findLastIndex((entry) => entry.at !== null && entry.at < since);
    return Math.max(0, before);
}

/**
 * A file that grew may also have been rewritten before it grew. The bytes its facts hashed must still hash the same,
 * or a read that hashes none of them would pass rewritten bytes off as the facts' own.
 */
export function factsStillHold(fd: number, facts: LineFold<unknown>): boolean {
    return readPrefixMark(fd, facts.consumed).digest() === facts.mark;
}

export function sameGeneration(facts: LineFold<unknown>, stat: Stats): boolean {
    return (
        facts.ino === stat.ino &&
        facts.size === stat.size &&
        facts.ctime === stat.ctimeMs &&
        facts.mtime === stat.mtimeMs
    );
}

/** Only complete newline-delimited records are committed. On failure the caller discards the whole session cache. */
export function advanceLines<T>(options: {
    path: string;
    start?: number;
    until?: number;
    kept?: LineFold<T>;
    /** A range read in an already verified generation needs no independent hash of the bytes before its cut. */
    verified?: LineFold<unknown>;
    initial: () => T;
    line: (state: T, bytes: Buffer, offset: number) => void;
}): LineFold<T> {
    const { path, start = 0, kept } = options;
    const fd = openSync(path, "r");
    try {
        const stat = fstatSync(fd);
        const { size, ino, mtimeMs, ctimeMs } = stat;
        const { verified } = options;
        if (verified && !sameGeneration(verified, stat) && !grownGeneration(verified, stat)) {
            throw new Error("transcript changed before range read");
        }
        if (verified && options.until === undefined) {
            throw new Error("a verified range read needs its end");
        }
        const until = options.until ?? size;
        if (start > until || until > size) {
            throw new Error("cut beyond end of transcript");
        }
        const candidate = kept && kept.start === start && kept.ino === ino && kept.consumed <= size ? kept : undefined;
        let prefix = options.verified && !candidate ? undefined : readPrefixMark(fd, candidate?.consumed ?? start);
        const usable = candidate && candidate.mark === prefix?.digest();
        if (candidate && !usable) {
            prefix = readPrefixMark(fd, start);
        }
        const fold = usable
            ? candidate
            : { ino, consumed: start, start, mark: "", state: options.initial(), size, mtime: mtimeMs, ctime: ctimeMs };
        const fragments: Buffer[] = [];
        let offset = fold.consumed;
        while (offset < until) {
            const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, until - offset));
            const count = readSync(fd, chunk, 0, chunk.length, offset);
            if (!count) {
                throw new Error("transcript shortened during scan");
            }
            const data = chunk.subarray(0, count);
            let from = 0;
            const newline = data.lastIndexOf(10);
            if (newline !== -1) {
                for (const fragment of fragments) {
                    prefix?.update(fragment);
                }
                prefix?.update(data.subarray(0, newline + 1));
            }
            for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, from)) {
                const last = data.subarray(from, end);
                const bytes = fragments.length ? Buffer.concat([...fragments, last]) : last;
                options.line(fold.state, bytes, fold.consumed);
                fragments.length = 0;
                fold.consumed = offset + end + 1;
                from = end + 1;
            }
            if (from < count) {
                fragments.push(data.subarray(from));

                if (offset + count - fold.consumed > MAX_RECORD_BYTES) {
                    throw new Error(`transcript record is longer than ${MAX_RECORD_BYTES} bytes`);
                }
            }
            offset += count;
        }
        if (fragments.length) {
            let complete = true;
            try {
                SafeJSON.parse(Buffer.concat(fragments).toString("utf8"), { strict: true });
            } catch {
                complete = false;
            }
            if (complete) {
                throw new Error("complete transcript record without its newline");
            }
        }
        let mark = prefix?.finish();
        // A live session appends while a scan runs. The consumed bytes still count when they hash the same now.
        if (mark?.stable === false && !options.verified) {
            const again = readPrefixMark(fd, fold.consumed).finish();
            mark = again.stable && again.digest === mark.digest ? again : mark;
        }
        const after = fstatSync(fd);
        const moved = verified !== undefined && !sameGeneration(verified, after);
        if (mark?.stable === false || (moved && (!grownGeneration(verified, after) || !factsStillHold(fd, verified)))) {
            throw new Error("transcript changed during scan");
        }
        // A range of a verified generation keeps that generation, so its reader can tell it belongs to those facts.
        const generation = verified ?? { size, mtime: mtimeMs, ctime: ctimeMs };
        Object.assign(fold, {
            mark: mark?.digest ?? "",
            size: generation.size,
            mtime: generation.mtime,
            ctime: generation.ctime,
        });
        return fold;
    } finally {
        closeSync(fd);
    }
}
