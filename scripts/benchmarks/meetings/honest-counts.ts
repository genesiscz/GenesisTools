/** What keeps a number of these benchmarks from looking better than what was measured. */
import type { SoundPiece } from "../../../src/meetings/lib/sound";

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
