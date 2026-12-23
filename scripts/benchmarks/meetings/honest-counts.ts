/** What keeps a number of these benchmarks from looking better than what was measured. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import type { z } from "zod";
import type { SoundPiece } from "../../../src/meetings/lib/sound";

/**
 * A measurement kept in `cache` for as long as what it was measured from stands: `inputs` and the identity of each of
 * `files`. A measurement with a failed read is not saved, so the next run tries it again.
 */
export async function cachedMeasure<T>(options: {
    cache: string | undefined;
    files: readonly string[];
    inputs: unknown;
    schema: z.ZodType<T>;
    measure: () => Promise<{ value: T; failed: number }>;
}): Promise<T> {
    const { cache, files, inputs, schema, measure } = options;
    const identities = files.map((path) => {
        const stat = statSync(path, { throwIfNoEntry: false });
        return { path, size: stat?.size, mtimeMs: stat?.mtimeMs };
    });
    const fingerprint = sha256Json({ inputs, identities });
    const kept = cache ? keptValue(cache, fingerprint, schema) : undefined;

    if (kept !== undefined) {
        return kept;
    }

    const { value, failed } = await measure();

    if (cache && !failed) {
        atomicWriteFileSync(cache, SafeJSON.stringify({ fingerprint, value }));
    }

    return value;
}

/** An unreadable file, an older shape and another fingerprint are all a miss. */
function keptValue<T>(cache: string, fingerprint: string, schema: z.ZodType<T>): T | undefined {
    if (!existsSync(cache)) {
        return undefined;
    }

    try {
        const saved: unknown = SafeJSON.parse(readFileSync(cache, "utf8"), { strict: true });

        if (saved && typeof saved === "object" && "value" in saved && "fingerprint" in saved) {
            return saved.fingerprint === fingerprint ? schema.parse(saved.value) : undefined;
        }

        return undefined;
    } catch {
        return undefined;
    }
}

/** The saved pictures that have a place on the lines, or why the meeting cannot count without any. */
export function savedPictures<T extends { at: string; file: string }>(
    rows: readonly T[],
    { folder, clock }: { folder: string; clock: { holds(ms: number): boolean } }
): Array<{ row: T; path: string }> | string {
    const pictures = rowsOnLines(rows, clock).flatMap((row) => {
        const path = join(folder, row.file);
        return existsSync(path) ? [{ row, path }] : [];
    });
    return pictures.length ? pictures : "no usable pictures";
}

/** A row whose read failed counts as `missed(row)`, so it never drops out of the totals. */
export function everyRow<T, R>(rows: readonly T[], found: ReadonlyMap<T, R>, missed: (row: T) => R): R[] {
    return rows.map((row) => found.get(row) ?? missed(row));
}

/** How far the piece that holds most of a file's first `durationSec` puts it from `trueSec`. */
export function largerPieceError(
    pieces: readonly SoundPiece[],
    minute: { trueSec: number; durationSec: number }
): number | undefined {
    const covered = ({ stretch, durationSec }: SoundPiece) =>
        Math.min(stretch?.toSec ?? durationSec, minute.durationSec) - (stretch?.fromSec ?? 0);
    const largest = pieces.toSorted((a, b) => covered(b) - covered(a))[0];
    return largest && largest.zeroSec - minute.trueSec;
}

/** The rows that have a place on the lines: inside a hole the clock gives a second near speech they never saw. */
export function rowsOnLines<T extends { at: string }>(rows: readonly T[], clock: { holds(ms: number): boolean }): T[] {
    return rows.filter((row) => clock.holds(Date.parse(row.at)));
}

/** The last second that a mark or a stretch of speech reaches. A mark without an end holds for `validSec`. */
export function markedEnd(
    marks: ReadonlyArray<{ tSec: number; validUntilSec?: number }>,
    segments: ReadonlyArray<{ endSec: number }>,
    validSec: number
): number {
    return Math.max(
        ...marks.map((mark) => mark.validUntilSec ?? mark.tSec + validSec),
        ...segments.map((segment) => segment.endSec)
    );
}

interface HashedRow<S> {
    id: string;
    parts: Readonly<Record<string, string>>;
    sizes: S;
}

/** Every meeting of either run that does not read the same in both: changed, `missing` or `added`. */
export function rowDifferences<S>(before: readonly HashedRow<S>[], now: readonly HashedRow<S>[]) {
    const saved = new Map(before.map((row) => [row.id, row]));
    const read = new Map(now.map((row) => [row.id, row]));
    const ids = new Set([...saved.keys(), ...read.keys()]);
    const differences = [...ids].flatMap((id) => {
        const old = saved.get(id);
        const row = read.get(id);
        let parts: string[];

        if (!old) {
            parts = ["added"];
        } else if (!row) {
            parts = ["missing"];
        } else {
            parts = Object.keys(old.parts).filter((part) => row.parts[part] !== old.parts[part]);
        }

        return parts.length ? [{ id, parts, before: old?.sizes, now: row?.sizes }] : [];
    });

    return { equal: ids.size - differences.length, of: ids.size, differences };
}
