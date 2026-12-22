// One diff for a run of edits to one file (the run row of codemode.tsx). Claude Code reports the hunks of each edit
// against the file as that edit found it, so the hunks of a run repeat each other's context and count their lines in
// different states of the file (2026-12-15: four ticked checkboxes drew four hunks, each with the same three lines
// around it). mergeHunks folds the steps into the diff from the file before the first edit to the file after the
// last one, where a line shows once.
import { isRecord } from "./shared";

/** A hunk as the Edit tool reports it: each of its lines starts with " ", "+" or "-". */
export interface Hunk {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: string[];
}

/** A line the steps showed: unchanged (" "), added by the run ("+") or removed by it ("-"). */
interface Line {
    mark: " " | "+" | "-";
    text: string;
}

/** A stretch of lines no step showed. */
interface Gap {
    gap: number;
}

type Entry = Line | Gap;

/** The unchanged lines a hunk keeps around its changes. */
const CONTEXT = 3;

function isGap(entry: Entry): entry is Gap {
    return "gap" in entry;
}

/** The hunks in the structuredPatch of a tool output, or undefined when it holds something else. */
export function hunksOf(value: unknown): Hunk[] | undefined {
    if (!Array.isArray(value)) {
        return undefined;
    }

    const hunks: Hunk[] = [];

    for (const item of value) {
        if (
            !isRecord(item) ||
            typeof item.oldStart !== "number" ||
            typeof item.oldLines !== "number" ||
            typeof item.newStart !== "number" ||
            typeof item.newLines !== "number" ||
            !Array.isArray(item.lines) ||
            !item.lines.every((line) => typeof line === "string")
        ) {
            return undefined;
        }

        hunks.push({
            oldStart: item.oldStart,
            oldLines: item.oldLines,
            newStart: item.newStart,
            newLines: item.newLines,
            lines: item.lines,
        });
    }

    return hunks;
}

/**
 * The index of the entry that is the file's line `line` now. A gap that holds the line is split, so the line starts
 * an entry. A removed line is no line of the file now, so it is never the answer.
 */
function seek(entries: Entry[], line: number): number {
    let at = 1;

    for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];

        if (entry === undefined) {
            break;
        }

        if (isGap(entry)) {
            if (line < at + entry.gap) {
                const before = line - at;

                if (before === 0) {
                    return index;
                }

                entries.splice(index, 1, { gap: before }, { gap: entry.gap - before });

                return index + 1;
            }

            at += entry.gap;
            continue;
        }

        if (entry.mark === "-") {
            continue;
        }

        if (at === line) {
            return index;
        }

        at += 1;
    }

    return entries.length;
}

/**
 * Applies the lines of one hunk at the file's line `start`. False when the hunk does not fit what the steps before
 * showed (another writer changed the file between two edits), or holds a line that is no change and no context.
 */
function applyHunk(entries: Entry[], start: number, lines: readonly string[]): boolean {
    let index = seek(entries, start);

    for (const raw of lines) {
        const mark = raw.charAt(0);
        const text = raw.slice(1);

        if (mark === "+") {
            entries.splice(index, 0, { mark: "+", text });
            index += 1;
            continue;
        }

        if (mark !== " " && mark !== "-") {
            return false;
        }

        let entry = entries[index];

        // The lines an earlier step removed stand before the file's next line.
        while (entry !== undefined && !isGap(entry) && entry.mark === "-") {
            index += 1;
            entry = entries[index];
        }

        if (entry === undefined) {
            return false;
        }

        if (isGap(entry)) {
            const rest = entry.gap - 1;
            entries.splice(index, 1, { mark, text }, ...(rest > 0 ? [{ gap: rest }] : []));
            index += 1;
            continue;
        }

        if (entry.text !== text) {
            return false;
        }

        if (mark === " ") {
            index += 1;
        } else if (entry.mark === "+") {
            // A line an earlier step added and this one removes was never in the first file or the last.
            entries.splice(index, 1);
        } else {
            entry.mark = "-";
            index += 1;
        }
    }

    return true;
}

/** The most line pairs `commonPairs` compares; a larger middle of a block draws as it is. */
const MAX_PAIRS = 1_000_000;

/**
 * The lines of a block that are unchanged, as pairs of indexes into `removed` and `added`. The equal lines at its start
 * and end pair up at any size; the lines between them go to `commonPairs`.
 */
function unchangedPairs(removed: readonly Line[], added: readonly Line[]): [number, number][] {
    const least = Math.min(removed.length, added.length);
    let head = 0;
    let tail = 0;

    while (head < least && removed[head]?.text === added[head]?.text) {
        head += 1;
    }

    while (tail < least - head && removed[removed.length - 1 - tail]?.text === added[added.length - 1 - tail]?.text) {
        tail += 1;
    }

    const between = commonPairs(removed.slice(head, removed.length - tail), added.slice(head, added.length - tail));

    return [
        ...Array.from({ length: head }, (_, i): [number, number] => [i, i]),
        ...between.map(([i, j]): [number, number] => [head + i, head + j]),
        ...Array.from({ length: tail }, (_, i): [number, number] => [
            removed.length - tail + i,
            added.length - tail + i,
        ]),
    ];
}

/** The lines both sides hold in the same order (their longest common subsequence), as pairs of indexes. */
function commonPairs(removed: readonly Line[], added: readonly Line[]): [number, number][] {
    if (removed.length * added.length > MAX_PAIRS) {
        return [];
    }

    // `longest[i][j]`: the lines in common between `removed` from i and `added` from j.
    const longest = Array.from({ length: removed.length + 1 }, () => new Array<number>(added.length + 1).fill(0));
    const at = (i: number, j: number): number => longest[i]?.[j] ?? 0;
    const same = (i: number, j: number): boolean => removed[i]?.text === added[j]?.text;

    for (let i = removed.length - 1; i >= 0; i--) {
        for (let j = added.length - 1; j >= 0; j--) {
            (longest[i] as number[])[j] = same(i, j) ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
        }
    }

    const pairs: [number, number][] = [];
    let i = 0;
    let j = 0;

    while (i < removed.length && j < added.length) {
        if (same(i, j)) {
            pairs.push([i, j]);
            i += 1;
            j += 1;
        } else if (at(i + 1, j) >= at(i, j + 1)) {
            i += 1;
        } else {
            j += 1;
        }
    }

    return pairs;
}

/**
 * The lines with each block of changes in the usual order, removed lines then added ones. A line a block removes and
 * adds back in the same order (a change a later step took back) is an unchanged line; a block that adds back all it
 * removed is no change.
 */
function settled(run: readonly Line[]): Line[] {
    const lines: Line[] = [];
    let block: Line[] = [];
    const unchanged = (from: readonly Line[]): Line[] => from.map((line): Line => ({ mark: " ", text: line.text }));
    const close = (): void => {
        const removed = block.filter((line) => line.mark === "-");
        const added = block.filter((line) => line.mark === "+");
        let fromRemoved = 0;
        let fromAdded = 0;

        for (const [i, j] of unchangedPairs(removed, added)) {
            lines.push(
                ...removed.slice(fromRemoved, i),
                ...added.slice(fromAdded, j),
                ...unchanged(removed.slice(i, i + 1))
            );
            fromRemoved = i + 1;
            fromAdded = j + 1;
        }

        lines.push(...removed.slice(fromRemoved), ...added.slice(fromAdded));
        block = [];
    };

    for (const line of run) {
        if (line.mark === " ") {
            close();
            lines.push(line);
        } else {
            block.push(line);
        }
    }

    close();

    return lines;
}

/** The known lines between two gaps as hunks: unchanged lines far from every change are left out. */
function hunksOfRun(run: readonly Line[], oldStart: number, newStart: number): Hunk[] {
    const lines = settled(run);
    const near = lines.map(() => false);

    lines.forEach((line, index) => {
        if (line.mark === " ") {
            return;
        }

        for (let at = Math.max(0, index - CONTEXT); at <= Math.min(lines.length - 1, index + CONTEXT); at++) {
            near[at] = true;
        }
    });

    const hunks: Hunk[] = [];
    let oldAt = oldStart;
    let newAt = newStart;
    let open: Hunk | undefined;

    for (const [index, line] of lines.entries()) {
        if (near[index]) {
            open ??= { oldStart: oldAt, oldLines: 0, newStart: newAt, newLines: 0, lines: [] };
            open.lines.push(line.mark + line.text);
            open.oldLines += line.mark === "+" ? 0 : 1;
            open.newLines += line.mark === "-" ? 0 : 1;
        } else if (open) {
            hunks.push(open);
            open = undefined;
        }

        oldAt += line.mark === "+" ? 0 : 1;
        newAt += line.mark === "-" ? 0 : 1;
    }

    if (open) {
        hunks.push(open);
    }

    return hunks;
}

/**
 * The hunks of the edits of one file, one list per edit in the order they ran, as one diff: from the file before the
 * first edit to the file after the last one. Undefined when the steps do not fit each other, or a hunk has a side
 * with no line (its start number then follows another rule); the caller then shows the steps as they are.
 */
export function mergeHunks(steps: ReadonlyArray<ReadonlyArray<Hunk>>): Hunk[] | undefined {
    const entries: Entry[] = [{ gap: Number.POSITIVE_INFINITY }];

    for (const step of steps) {
        // The hunks of one step count their old lines in the file before the step, so each one moves by what the
        // hunks above it added or removed.
        let shift = 0;

        for (const hunk of [...step].sort((a, b) => a.oldStart - b.oldStart)) {
            if (hunk.oldLines === 0 || hunk.newLines === 0 || !applyHunk(entries, hunk.oldStart + shift, hunk.lines)) {
                return undefined;
            }

            shift += hunk.newLines - hunk.oldLines;
        }
    }

    const hunks: Hunk[] = [];
    let oldAt = 1;
    let newAt = 1;
    let run: Line[] = [];
    let runOld = 1;
    let runNew = 1;

    for (const entry of entries) {
        if (isGap(entry)) {
            hunks.push(...hunksOfRun(run, runOld, runNew));
            run = [];
            oldAt += entry.gap;
            newAt += entry.gap;
            continue;
        }

        if (run.length === 0) {
            runOld = oldAt;
            runNew = newAt;
        }

        run.push(entry);
        oldAt += entry.mark === "+" ? 0 : 1;
        newAt += entry.mark === "-" ? 0 : 1;
    }

    hunks.push(...hunksOfRun(run, runOld, runNew));

    return hunks;
}
