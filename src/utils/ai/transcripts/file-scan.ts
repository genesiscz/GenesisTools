/**
 * Byte-level scans over a whole transcript, for the few facts a list row needs that no head or
 * tail slice holds: how many tool calls an agent made, which Agent calls it started, and the
 * `<task-notification>` statuses a parent received.
 *
 * The file is read in fixed chunks and searched with `Buffer.indexOf`, never split into lines or
 * parsed as JSON. Measured 2026-10-01 on one session's 41 sub-agent files (162 MB): 25 ms warm,
 * 46 ms cold, which is why a list may afford it where a JSON parse of the same bytes would not.
 *
 * The needles match raw JSON bytes. A needle quoted inside a string value is escaped there
 * (`\"type\":\"tool_use\"`), so text that merely mentions a tool call is not counted as one.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { isRecord } from "@genesiscz/utils/object";
import { detachedCopy } from "@genesiscz/utils/string";
import { loadScan, saveScan } from "./scan-store";

const CHUNK_BYTES = 4 * 1024 * 1024;

/** Where a scan starts reading, and before which offset a match must start to be reported. */
export interface ScanRange {
    from?: number;
    until?: number;
    /** One append-only scan keeps its descriptor open across prefix verification and both scan ranges. */
    fd?: number;
    prefix?: PrefixMark;
}

/**
 * Calls `onMatch` once per occurrence of `needle`, with the bytes from the match to at most
 * `window` bytes after it (less at the end of the file). Returns false when the file is unreadable.
 * `range` scans a part: reading starts at `from`, and only matches that start before `until` count
 * (their window may still run past it).
 */
export function scanFileMatches(
    path: string,
    needle: string,
    window: number,
    onMatch: (slice: Buffer) => void,
    range: ScanRange = {}
): boolean {
    const pattern = Buffer.from(needle);
    const span = Math.max(window, pattern.length);
    const until = range.until ?? Number.POSITIVE_INFINITY;
    let fd: number | null = null;

    try {
        fd = range.fd ?? openSync(path, "r");
        // Sized to what is left to read, not a fixed 4 MB: a resumed scan reads a few hundred bytes, and a
        // zeroed 4 MB buffer per file per call was the largest cost of a hub agents refresh (2026-10-08).
        // Unzeroed: only bytes a read filled (plus carried ones) are ever looked at.
        const left = Math.max(0, fstatSync(fd).size - (range.from ?? 0));
        const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, left) + span);
        const chunk = buffer.length - span;
        let carried = 0;
        let position = range.from ?? 0;
        // The file offset of `buffer[0]`.
        let base = position;

        for (;;) {
            const read = readSync(fd, buffer, carried, Math.max(0, Math.min(chunk, buffer.length - carried)), position);
            if (range.prefix) {
                const committed = Math.max(0, Math.min(read, until - position));
                range.prefix.update(buffer.subarray(carried, carried + committed));
            }

            position += read;
            const end = carried + read;
            const done = read === 0;
            // A match that starts inside the last `span` bytes may run past this chunk: it is
            // carried into the next read instead, so it is reported exactly once and whole.
            const limit = done ? end : Math.max(0, end - span);
            const view = buffer.subarray(0, end);
            let index = view.indexOf(pattern);

            while (index !== -1 && index < limit) {
                if (base + index >= until) {
                    return true;
                }

                onMatch(view.subarray(index, Math.min(end, index + span)));
                index = view.indexOf(pattern, index + pattern.length);
            }

            if (done || base + limit >= until) {
                return true;
            }

            buffer.copy(buffer, 0, limit, end);
            base += limit;
            carried = end - limit;
        }
    } catch (error) {
        logger.debug({ error, path }, "[transcripts] file scan failed");
        return false;
    } finally {
        if (fd !== null && range.fd === undefined) {
            closeSync(fd);
        }
    }
}

interface ScanEntry<S> {
    ino: number;
    /** The file's size and change times when `mark` was last seen to hold. */
    generation: string;
    /** Every match that starts before this offset is in `state`, whole. */
    committed: number;
    /** The prefix mark of the bytes before `committed` (`readPrefixMark`), to detect a rewritten file. */
    mark: string;
    state: S;
    /** What the scan store holds of this entry. */
    stored: { committed: number; generation: string } | null;
}

const MARK_CACHE_LIMIT = 40_000;
/** Per file and offset: the verified prefix hash, for a file whose generation did not move. Twice SCAN_CACHE_LIMIT. */
const marks = new Map<string, { generation: string } & SavedPrefix>();

function prefixIdentity(fd: number): { key: string; generation: string } {
    const status = fstatSync(fd, { bigint: true });
    return {
        key: `${status.dev}:${status.ino}`,
        generation: `${status.size}:${status.mtimeNs}:${status.ctimeNs}`,
    };
}

/** Which file stands at `fd`, with its size and change times: equal means that no byte of it was written. */
export function fileStamp(fd: number): string {
    const { key, generation } = prefixIdentity(fd);
    return `${key}:${generation}`;
}

export interface PrefixCheckpoint {
    digest: string;
    /** False when the file changed while it was read. */
    stable: boolean;
    /** The bytes the digest stands for. */
    consumed: number;
    /** The file's size and change times when the mark was taken. */
    generation: string;
}

export interface PrefixMark {
    digest(): string;
    update(bytes: Uint8Array): void;
    finish(): PrefixCheckpoint;
}

/**
 * The bytes of one block of the prefix hash. Small, because a cached hash keeps the bytes after its last whole
 * block (at most 16 MB at the 4,000-entry cap), and as cheap as large: 19 ms for 208 MB against 17 ms with 64 KB.
 */
const BLOCK_BYTES = 4 * 1024;

/**
 * A prefix is hashed whole up to here. After it one block per `SAMPLE_STEP` is hashed, and the last whole block before
 * the prefix's end, so a check costs a bounded read however long the transcript is. Hashing every byte cost 219 ms of
 * CPU per appended line of a 2.86 GB session, and a read of the whole file from the disk whenever it had left the file
 * cache (2026-12-30).
 *
 * A rewrite that changes the length moves every later byte, so the blocks after it tell. What is not seen: bytes past
 * `WHOLE_BYTES` changed in place, at the same length, between two sampled blocks. The harnesses only append, and
 * a tool that rewrites a transcript writes a new file and renames it (another inode).
 */
const WHOLE_BYTES = 16 * 1024 * 1024;
const SAMPLE_STEP = 1024 * 1024;

/** What a cache keeps of a prefix hash: the hash of its blocks and a copy of the bytes after them. */
interface SavedPrefix {
    chain: bigint;
    aligned: number;
    tail: Uint8Array;
    /** The last whole block, once the prefix is longer than `WHOLE_BYTES`. */
    last?: Uint8Array;
}

/**
 * A streaming 64-bit xxHash3 of a file prefix, over 4 KB blocks at fixed file offsets: each whole block that
 * counts (`WHOLE_BYTES`) is hashed with the hash of the blocks before it as its seed, and the digest hashes the partial last block the same way,
 * with the length. Any split of the same bytes into updates gives the same digest, which the prefix check needs: a
 * scan extends the hash with the slices it reads, a later check hashes the same bytes in 4 MB reads.
 *
 * It is a change check, not a cryptographic one: a transcript writer does not try to forge a collision. SHA-256 did
 * the same job at 85 ms for a 207 MB transcript against 18 ms for xxHash3 (11 ms of it the read), measured
 * 2026-11-05 on Bun 1.4.2; xxHash3 with a bigint seed gives the same values on Bun 1.3.13.
 */
class PrefixHash {
    private readonly tail = Buffer.allocUnsafe(BLOCK_BYTES);
    private tailLength = 0;
    private chain = 0n;
    private aligned = 0;
    private last: Uint8Array | undefined;

    constructor(saved?: SavedPrefix) {
        if (saved) {
            this.chain = saved.chain;
            this.aligned = saved.aligned;
            this.tail.set(saved.tail);
            this.tailLength = saved.tail.byteLength;
            this.last = saved.last && new Uint8Array(saved.last);
        }
    }

    saved(): SavedPrefix {
        return {
            chain: this.chain,
            aligned: this.aligned,
            tail: new Uint8Array(this.tail.subarray(0, this.tailLength)),
            ...(this.last ? { last: new Uint8Array(this.last) } : {}),
        };
    }

    /** One whole block at `aligned`: hashed when it lies in the whole part or is a sampled one. */
    private block(bytes: Uint8Array): void {
        if (this.aligned < WHOLE_BYTES || this.aligned % SAMPLE_STEP === 0) {
            this.chain = Bun.hash.xxHash3(bytes, this.chain);
        }

        this.aligned += BLOCK_BYTES;
    }

    private keepLast(bytes: Uint8Array): void {
        if (this.aligned > WHOLE_BYTES) {
            this.last ??= new Uint8Array(BLOCK_BYTES);
            this.last.set(bytes);
        }
    }

    /** Extends a hash of the first `WHOLE_BYTES` to `until`, reading only the blocks that count. */
    readSamples(fd: number, until: number): void {
        const end = until - (until % BLOCK_BYTES);
        const read = (at: number, length: number): Uint8Array => {
            const bytes = Buffer.allocUnsafe(length);
            for (let got = 0; got < length; ) {
                const count = readSync(fd, bytes, got, length - got, at + got);
                if (count === 0) {
                    throw new Error("Transcript shortened while checking its consumed prefix");
                }

                got += count;
            }

            return bytes;
        };

        for (; this.aligned < end; this.aligned += SAMPLE_STEP) {
            this.chain = Bun.hash.xxHash3(read(this.aligned, BLOCK_BYTES), this.chain);
        }

        this.aligned = end;
        if (end > WHOLE_BYTES) {
            this.keepLast(read(end - BLOCK_BYTES, BLOCK_BYTES));
        }

        this.tail.set(read(end, until - end));
        this.tailLength = until - end;
    }

    update(bytes: Uint8Array): void {
        let offset = 0;
        if (this.tailLength > 0) {
            const take = Math.min(BLOCK_BYTES - this.tailLength, bytes.byteLength);
            this.tail.set(bytes.subarray(0, take), this.tailLength);
            this.tailLength += take;
            offset = take;
            if (this.tailLength < BLOCK_BYTES) {
                return;
            }

            this.block(this.tail);
            this.keepLast(this.tail);
            this.tailLength = 0;
        }

        const blocksFrom = offset;
        while (bytes.byteLength - offset >= BLOCK_BYTES) {
            this.block(bytes.subarray(offset, offset + BLOCK_BYTES));
            offset += BLOCK_BYTES;
        }

        if (offset > blocksFrom) {
            this.keepLast(bytes.subarray(offset - BLOCK_BYTES, offset));
        }

        if (offset < bytes.byteLength) {
            this.tail.set(bytes.subarray(offset), 0);
            this.tailLength = bytes.byteLength - offset;
        }
    }

    digest(): string {
        const seed = this.last ? Bun.hash.xxHash3(this.last, this.chain) : this.chain;
        const digest = Bun.hash.xxHash3(this.tail.subarray(0, this.tailLength), seed);
        return `${this.aligned + this.tailLength}:${digest.toString(16)}`;
    }
}

// hashPrefix is synchronous and PrefixHash copies its tail. Verifying hundreds of files can share this buffer.
let hashBuffer: Buffer | undefined;

/** Feeds the file's first `until` bytes to an empty hash: whole up to `WHOLE_BYTES`, in samples after it. */
function hashPrefix(fd: number, hash: PrefixHash, until: number): void {
    const whole = Math.min(until, WHOLE_BYTES);
    const length = Math.min(CHUNK_BYTES, whole);
    if (!hashBuffer || hashBuffer.length < length) {
        hashBuffer = Buffer.allocUnsafe(length);
    }
    const buffer = hashBuffer;
    let position = 0;
    while (position < whole) {
        const read = readSync(fd, buffer, 0, Math.min(buffer.length, whole - position), position);
        if (read === 0) {
            throw new Error("Transcript shortened while checking its consumed prefix");
        }

        hash.update(buffer.subarray(0, read));
        position += read;
    }

    if (until > whole) {
        hash.readSamples(fd, until);
    }
}

/**
 * Verify one consumed prefix, then extend the hash with the exact new bytes the caller commits. A changed
 * generation reads the old prefix once; an unchanged nanosecond stat generation reuses its verified hash and reads
 * nothing. Metadata-equal mutations are outside that fast-cache contract. Every retained state is checked after the
 * read.
 *
 * Cost on the live path: every append changes the generation, so each resumed read checks the consumed prefix again:
 * every byte of its first `WHOLE_BYTES`, then the sampled blocks (see there for what a sample cannot see).
 */
export function readPrefixMark(fd: number, offset: number): PrefixMark {
    const identity = prefixIdentity(fd);
    const oldKey = `${identity.key}:${offset}`;
    const cached = marks.get(oldKey);
    const reused = cached?.generation === identity.generation ? cached : undefined;
    const hash = new PrefixHash(reused);
    if (!reused) {
        hashPrefix(fd, hash, offset);
    }

    let consumed = offset;
    const retain = (key: string): void => {
        marks.delete(key);
        marks.set(key, { generation: identity.generation, ...hash.saved() });
        if (marks.size > MARK_CACHE_LIMIT) {
            const oldest = marks.keys().next().value;
            if (oldest !== undefined) {
                marks.delete(oldest);
            }
        }
    };
    if (prefixIdentity(fd).generation === identity.generation) {
        retain(oldKey);
    }

    return {
        digest: () => hash.digest(),
        update(bytes) {
            hash.update(bytes);
            consumed += bytes.byteLength;
        },
        finish() {
            const final = prefixIdentity(fd);
            const stable = final.key === identity.key && final.generation === identity.generation;
            const key = `${identity.key}:${consumed}`;
            if (stable) {
                retain(key);
            } else {
                marks.delete(oldKey);
                marks.delete(key);
            }

            return { digest: hash.digest(), stable, consumed, generation: identity.generation };
        },
    };
}

/** A file that a live session writes can change between any two reads of it, but not many times in a row. */
const SETTLE_TRIES = 3;

/**
 * The end of a resumed read. A live session appends while its transcript is read, and the bytes that were consumed
 * still count when they hash the same afterwards. Without this second look the longest transcripts, whose first scan
 * takes a second or more, were the ones whose scan was never kept.
 */
export function finishPrefix(fd: number, prefix: PrefixMark): PrefixCheckpoint {
    const read = prefix.finish();
    if (read.stable) {
        return read;
    }

    for (let tries = 0; tries < SETTLE_TRIES; tries++) {
        const again = readPrefixMark(fd, read.consumed).finish();
        if (again.digest !== read.digest) {
            return read;
        }

        if (again.stable) {
            return again;
        }
    }

    return read;
}

/** A compatibility read for callers that only need the current prefix digest. */
export function markBefore(fd: number, offset: number): string {
    return readPrefixMark(fd, offset).finish().digest;
}

/**
 * The mark of a file's first `offset` bytes, for a cache that knows a file by its size and time. Claude Code sets a new
 * time on the transcript of every open session once an hour and writes nothing, so a new time alone is no rewrite: the
 * caches that took it for one read every open session whole, each hour (720 MB for one of them, 2026-12-30).
 * Undefined when the file cannot be read.
 */
export function prefixMarkOf(path: string, offset: number): string | undefined {
    let fd: number | null = null;
    try {
        fd = openSync(path, "r");
        return markBefore(fd, offset);
    } catch (error) {
        logger.debug({ error, path, offset }, "[transcripts] no mark of a file's start");
        return undefined;
    } finally {
        if (fd !== null) {
            closeSync(fd);
        }
    }
}

/** A prefix mark that the file at `fd` still matches, with its hash at the `length` bytes that the mark names. */
export interface VerifiedPrefix {
    length: number;
    prefix: PrefixMark;
}

/**
 * Whether the file still begins with the bytes that `mark` names. A mark says how many they are. Null for no mark, a
 * mark of another form, a shorter file and other bytes.
 */
export function verifiedPrefix(fd: number, mark: string | undefined): VerifiedPrefix | null {
    const length = Number(mark?.match(/^(\d+):/)?.[1]);
    try {
        if (!(length <= fstatSync(fd).size)) {
            return null;
        }

        const prefix = readPrefixMark(fd, length);
        return prefix.digest() === mark ? { length, prefix } : null;
    } catch (error) {
        logger.debug({ error, length }, "[transcripts] the start of a file could not be checked");
        return null;
    }
}

/**
 * The running mark of what a reader parsed: the file's first `from` bytes, then each run of whole lines it is handed.
 * The mark comes from those lines, so a rewrite while they were read does not pass as read.
 */
export function parsedPrefix(fd: number, from: number, verified?: VerifiedPrefix | null) {
    let prefix = verified?.length === from ? verified.prefix : readPrefixMark(fd, from);
    let at = from;
    return {
        /** Takes the lines that end at byte `end` of the file. */
        add(lines: string, end: number): void {
            const bytes = Buffer.from(lines, "utf8");
            const start = end - bytes.byteLength;
            // A line past the read limit is skipped and never handed over: the file gives the bytes up to here.
            if (start !== at) {
                prefix = readPrefixMark(fd, start);
            }

            prefix.update(bytes);
            at = end;
        },
        /** The mark of the lines taken so far. */
        digest: (): string => prefix.digest(),
        /** The mark of the first `to` bytes: what was taken, and what no parser got after it (an unfinished line). */
        finish(to: number): string {
            const chunk = Buffer.allocUnsafe(Math.max(0, Math.min(CHUNK_BYTES, to - at)));
            while (at < to) {
                const count = readSync(fd, chunk, 0, Math.min(chunk.length, to - at), at);
                if (count === 0) {
                    throw new Error("Transcript shortened while checking its consumed prefix");
                }

                prefix.update(chunk.subarray(0, count));
                at += count;
            }

            return finishPrefix(fd, prefix).digest;
        },
    };
}

/**
 * Most entries kept: one per sub-agent file and parent transcript a hub list reads. Above the number of files one
 * roster read visits (about 9,000 on 2026-12-09), or the read evicts each entry before it comes round again and
 * rescans every file whole (READ_AGENT_CACHE_LIMIT in subagents.ts).
 */
const SCAN_CACHE_LIMIT = 20_000;
const scanCache = new Map<string, ScanEntry<unknown>>();

/** How a scan's state goes into the scan store and back. */
export interface ScanStoring<S> {
    /** Names the scan and its version: a change of what `apply` keeps needs a new name, or old rows answer for it. */
    kind: string;
    pack: (state: S) => unknown;
    /** The state of a stored row; null when it does not have the expected shape. */
    unpack: (stored: unknown) => S | null;
}

/** A growing transcript is stored again once it grew this much; a fresh process scans at most this much of it. */
const STORE_STEP_BYTES = 4 * 1024 * 1024;
/** A transcript that nobody wrote for this long is stored whatever its size. */
const STORE_QUIET_MS = 10 * 60_000;

function storedEntry<S>(storing: ScanStoring<S>, path: string): ScanEntry<S> | undefined {
    const found = loadScan(storing.kind, path);
    const state = found ? storing.unpack(found.state) : null;

    return found && state !== null
        ? { ...found, state, stored: { committed: found.committed, generation: found.generation } }
        : undefined;
}

function storeEntry<S>(options: { storing: ScanStoring<S>; path: string; entry: ScanEntry<S>; mtimeMs: number }): void {
    const { storing, path, entry, mtimeMs } = options;
    const grew = entry.committed - (entry.stored?.committed ?? 0) >= STORE_STEP_BYTES;
    const quiet = Date.now() - mtimeMs > STORE_QUIET_MS && entry.stored?.generation !== entry.generation;
    if (!grew && !quiet) {
        return;
    }

    const { ino, generation, committed, mark } = entry;
    saveScan(storing.kind, path, { ino, generation, committed, mark, state: storing.pack(entry.state) });
    entry.stored = { committed, generation };
}

function rememberScan(key: string, entry: ScanEntry<unknown>): void {
    scanCache.delete(key);
    scanCache.set(key, entry);
    if (scanCache.size > SCAN_CACHE_LIMIT) {
        const oldest = scanCache.keys().next().value;
        if (oldest !== undefined) {
            scanCache.delete(oldest);
        }
    }
}

/** For a test: what a new process knows, which is only what the scan store holds. */
export function forgetScans(): void {
    scanCache.clear();
    marks.clear();
}

/**
 * `scanFileMatches` over an append-only file, resumed where the last scan of the same file and needle
 * stopped. A transcript only grows, so the matches before the old end stay what they were: only the new
 * bytes are read. Matches whose window may still grow (the last `span` bytes) are scanned each time into
 * a copy and never kept. A file that was replaced (another inode) or shrank starts over. Measured
 * 2026-10-08: the hub's agents list read every sub-agent transcript of every parent on every refresh
 * (158 refreshes, 1.29 s each); a resident process now reads only what was appended since. With `storing` a
 * new process does too.
 */
export function scanAppendOnly<S>(options: {
    path: string;
    needle: string;
    window: number;
    initial: () => S;
    copy: (state: S) => S;
    apply: (state: S, slice: Buffer) => void;
    storing?: ScanStoring<S>;
}): S | null {
    const { path, needle, window, storing } = options;
    const key = `${needle}\u0000${path}`;
    let fd: number | null = null;
    try {
        fd = openSync(path, "r");
        const { size, ino, mtimeMs } = fstatSync(fd);
        const cached =
            (scanCache.get(key) as ScanEntry<S> | undefined) ?? (storing ? storedEntry(storing, path) : undefined);
        if (cached?.ino === ino && cached.generation === prefixIdentity(fd).generation) {
            const state = options.copy(cached.state);
            if (
                scanFileMatches(path, needle, window, (slice) => options.apply(state, slice), {
                    from: cached.committed,
                    fd,
                })
            ) {
                rememberScan(key, cached as ScanEntry<unknown>);
                return state;
            }
        }

        let prefix = readPrefixMark(fd, cached?.ino === ino && cached.committed <= size ? cached.committed : 0);
        const usable =
            cached !== undefined && cached.ino === ino && cached.committed <= size && prefix.digest() === cached.mark;
        const entry: ScanEntry<S> =
            usable && cached
                ? cached
                : { ino, generation: "", committed: 0, mark: "", state: options.initial(), stored: null };
        if (!usable) {
            prefix = readPrefixMark(fd, 0);
        }

        const span = Math.max(window, needle.length);
        const safeEnd = Math.max(entry.committed, size - span);
        if (safeEnd > entry.committed) {
            const next = options.copy(entry.state);
            const ok = scanFileMatches(path, needle, window, (slice) => options.apply(next, slice), {
                from: entry.committed,
                until: safeEnd,
                fd,
                prefix,
            });
            if (!ok) {
                scanCache.delete(key);
                return null;
            }

            entry.state = next;
            entry.committed = safeEnd;
        }

        const result = options.copy(entry.state);
        const ok = scanFileMatches(path, needle, window, (slice) => options.apply(result, slice), {
            from: safeEnd,
            fd,
        });
        if (!ok) {
            scanCache.delete(key);
            return null;
        }

        const checkpoint = finishPrefix(fd, prefix);
        entry.mark = checkpoint.digest;
        entry.generation = checkpoint.generation;
        scanCache.delete(key);
        if (checkpoint.stable) {
            rememberScan(key, entry as ScanEntry<unknown>);
            if (storing) {
                storeEntry({ storing, path, entry, mtimeMs });
            }
        }

        return result;
    } catch (error) {
        scanCache.delete(key);
        logger.debug({ error, path }, "[transcripts] file scan failed");
        return null;
    } finally {
        if (fd !== null) {
            closeSync(fd);
        }
    }
}

export interface ToolCallScan {
    toolCalls: number;
    /** The `tool_use` ids of the Agent (or legacy Task) calls, in file order: the agents it started. */
    agentCalls: string[];
}

const TOOL_CALL_STORING: ScanStoring<ToolCallScan> = {
    kind: "claude-tool-calls@1",
    pack: (scan) => scan,
    unpack: (stored) =>
        isRecord(stored) &&
        typeof stored.toolCalls === "number" &&
        Array.isArray(stored.agentCalls) &&
        stored.agentCalls.every((id) => typeof id === "string")
            ? { toolCalls: stored.toolCalls, agentCalls: stored.agentCalls }
            : null,
};

/** The scans that only count: a worker's log grows as a transcript does. */
function countStoring(kind: string): ScanStoring<{ count: number }> {
    return {
        kind,
        pack: (state) => state,
        unpack: (stored) => (isRecord(stored) && typeof stored.count === "number" ? { count: stored.count } : null),
    };
}

const CLAUDE_TOOL_USE = '"type":"tool_use","id":"';
const CLAUDE_AGENT_CALL = /^"type":"tool_use","id":"([^"]+)","name":"(?:Agent|Task)"/;

/** Tool calls in a Claude transcript, and which of them started an agent. Null when unreadable. */
export function scanClaudeToolCalls(path: string): ToolCallScan | null {
    return scanAppendOnly<ToolCallScan>({
        path,
        needle: CLAUDE_TOOL_USE,
        window: 160,
        initial: () => ({ toolCalls: 0, agentCalls: [] }),
        copy: (scan) => ({ toolCalls: scan.toolCalls, agentCalls: [...scan.agentCalls] }),
        apply: (scan, slice) => {
            scan.toolCalls++;
            const agent = CLAUDE_AGENT_CALL.exec(slice.toString("latin1"));
            if (agent) {
                // Kept in the scan cache: a capture points into its window string (see detachedCopy).
                scan.agentCalls.push(detachedCopy(agent[1]));
            }
        },
        storing: TOOL_CALL_STORING,
    });
}

const CODEX_ITEM_STARTED = '"method":"item/started","params":{"item":{"type":"';
/** Items a codex turn produces that are not tool calls. */
const CODEX_NON_TOOL_ITEMS = new Set(["userMessage", "agentMessage", "reasoning"]);

/** Tool calls in a `tools codex` worker's event log (`<name>.jsonl`). Null when unreadable. */
export function scanCodexWorkerToolCalls(path: string): number | null {
    return (
        scanAppendOnly<{ count: number }>({
            path,
            needle: CODEX_ITEM_STARTED,
            window: CODEX_ITEM_STARTED.length + 40,
            initial: () => ({ count: 0 }),
            copy: (state) => ({ count: state.count }),
            apply: (state, slice) => {
                const type = /^[A-Za-z]+/.exec(slice.subarray(CODEX_ITEM_STARTED.length).toString("latin1"))?.[0];
                if (type && !CODEX_NON_TOOL_ITEMS.has(type)) {
                    state.count++;
                }
            },
            storing: countStoring("codex-worker-tool-calls@1"),
        })?.count ?? null
    );
}

/** Tool calls in a grok turn file (`<name>.turn<N>.jsonl`, ACP updates). Null when unreadable. */
export function scanGrokToolCalls(path: string): number | null {
    return (
        scanAppendOnly<{ count: number }>({
            path,
            needle: '"type":"tool_call","',
            window: 32,
            initial: () => ({ count: 0 }),
            copy: (state) => ({ count: state.count }),
            apply: (state) => {
                state.count++;
            },
            storing: countStoring("grok-tool-calls@1"),
        })?.count ?? null
    );
}

export interface TaskNotification {
    /** For an agent, its id (`a0564…`); for a background shell, the task id. */
    taskId: string;
    toolUseId: string | null;
    /** `completed`, `failed`, `killed`, … as Claude Code wrote it. */
    status: string;
}

// The JSON-escaped newline between the tags is a literal backslash and `n` in the file.
const NOTIFICATION = "<task-notification>\\n<task-id>";
const NOTIFICATION_WINDOW = 1500;

function isNotification(value: unknown): value is TaskNotification {
    return (
        isRecord(value) &&
        typeof value.taskId === "string" &&
        typeof value.status === "string" &&
        (value.toolUseId === null || typeof value.toolUseId === "string")
    );
}

const NOTIFICATION_STORING: ScanStoring<Map<string, TaskNotification>> = {
    kind: "claude-task-notifications@1",
    pack: (notifications) => [...notifications.values()],
    unpack: (stored) =>
        Array.isArray(stored) && stored.every(isNotification)
            ? new Map(stored.map((notification) => [notification.taskId, notification]))
            : null,
};

/**
 * The last `<task-notification>` status per task id in a parent transcript, in file order, so a
 * later notification for the same task wins. A notification with no `<status>` (a Monitor event)
 * is skipped.
 */
export function readTaskNotifications(path: string): Map<string, TaskNotification> {
    return (
        scanAppendOnly<Map<string, TaskNotification>>({
            path,
            needle: NOTIFICATION,
            window: NOTIFICATION_WINDOW,
            initial: () => new Map(),
            copy: (notifications) => new Map(notifications),
            apply: (notifications, slice) => {
                const text = slice.toString("utf8");
                const close = text.indexOf("</task-notification>");
                const body = close === -1 ? text : text.slice(0, close);
                const taskId = /<task-id>([^<]+)<\/task-id>/.exec(body)?.[1];
                const status = /<status>([^<]+)<\/status>/.exec(body)?.[1];
                if (!taskId || !status) {
                    return;
                }

                const toolUseId = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(body)?.[1];
                // Kept in the scan cache for every parent transcript. A regex capture points into its 1,500-byte
                // window, so 24,882 kept notifications held 44 MB of windows alive (heap snapshot, 2026-12-09).
                const id = detachedCopy(taskId);
                notifications.set(id, {
                    taskId: id,
                    toolUseId: toolUseId === undefined ? null : detachedCopy(toolUseId),
                    status: detachedCopy(status),
                });
            },
            storing: NOTIFICATION_STORING,
        }) ?? new Map()
    );
}
