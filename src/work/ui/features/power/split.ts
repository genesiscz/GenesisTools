/**
 * "Split…" (M1-18): the lines of an item's acceptance and text, picked with check boxes, become children of it, or one
 * new item beside it or under it. The picked lines leave the source in the same batch, after the new items exist, so
 * a refused write never loses a line.
 */
import { type BatchCall, defined } from "./replies";

export type SplitSource = "acceptance" | "body";

export interface SplitLine {
    /** "acceptance:3": the source and the line's index there. */
    id: string;
    source: SplitSource;
    index: number;
    /** The line as written. */
    text: string;
    /** The line without its bullet or check box: the title a child gets. */
    title: string;
}

const BULLET = /^\s*(?:[-*+•]\s+|\d+[.)]\s+)?(?:\[[ xX]\]\s+)?/;

/** Words only: no markdown marks, one space, lower case, so a rendered selection compares with the markdown line. */
function plainWords(text: string): string {
    return text
        .replace(/[*_`~#>[\]()|]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}

/**
 * The lines a text selection covers (M1-18, the right click form): each selected line that is a whole line, or else
 * the one line that holds it, of at least three characters. A part that several lines hold names none of them, so no
 * line leaves the source by guess. `source` keeps the pick to the block it was made in.
 */
export function linesInSelection(lines: readonly SplitLine[], selection: string, source?: SplitSource): Set<string> {
    const parts = selection
        .split("\n")
        .map((part) => plainWords(part.replace(BULLET, "")))
        .filter((part) => part.length > 0);
    const candidates = lines
        .filter((line) => source === undefined || line.source === source)
        .map((line) => ({ id: line.id, words: plainWords(line.title) }));
    const picked = new Set<string>();

    for (const part of parts) {
        const equal = candidates.filter((line) => line.words === part);
        const holding =
            equal.length > 0 ? equal : part.length >= 3 ? candidates.filter((line) => line.words.includes(part)) : [];

        // As many equal lines as the selection says it holds are picked; more than that is ambiguous.
        if (holding.length > 0 && holding.length <= parts.filter((other) => other === part).length) {
            for (const line of holding) {
                picked.add(line.id);
            }
        }
    }

    return new Set(candidates.filter((line) => picked.has(line.id)).map((line) => line.id));
}

/** Every line with words of the acceptance, then of the text. */
export function splitLines(item: { body?: string; acceptance?: string }): SplitLine[] {
    const sources: [SplitSource, string | undefined][] = [
        ["acceptance", item.acceptance],
        ["body", item.body],
    ];

    return sources.flatMap(([source, text]) =>
        (text ?? "").split("\n").flatMap((line, index): SplitLine[] => {
            const title = line.replace(BULLET, "").trim();
            return title === "" ? [] : [{ id: `${source}:${index}`, source, index, text: line, title }];
        })
    );
}

export interface SplitItem {
    id: string;
    type: string;
    rev: number;
    /** The parent of the source, for a new item beside it. */
    parent?: string;
    body?: string;
    acceptance?: string;
}

export interface SplitPlan {
    /** children: each picked line is a child. one: the picked lines go into one new item. */
    mode: "children" | "one";
    picked: ReadonlySet<string>;
    /** The type of each child (mode children). */
    childType: string;
    /** The new item's title (mode one). */
    title: string;
    /** Mode one: under the source, or beside it. */
    place: "child" | "sibling";
    /** Take the picked lines out of the source. */
    removeMoved: boolean;
}

function without(text: string | undefined, source: SplitSource, picked: ReadonlySet<string>): string | null {
    const kept = (text ?? "").split("\n").filter((_, index) => !picked.has(`${source}:${index}`));
    return trimBlankLines(kept) ?? null;
}

/** The batch of a split: the new items first, then the edit that takes the moved lines out of the source. */
export function splitCalls(item: SplitItem, lines: readonly SplitLine[], plan: SplitPlan): BatchCall[] {
    const picked = lines.filter((line) => plan.picked.has(line.id));

    if (picked.length === 0) {
        return [];
    }

    const adds: BatchCall[] =
        plan.mode === "children"
            ? picked.map((line) => ({
                  method: "add",
                  params: { title: line.title, type: plan.childType, parent: item.id },
              }))
            : [
                  {
                      method: "add",
                      params: defined({
                          title: plan.title.trim(),
                          type: item.type,
                          parent: plan.place === "child" ? item.id : item.parent,
                          acceptance: joinLines(picked, "acceptance"),
                          body: joinLines(picked, "body"),
                      }),
                  },
              ];

    if (!plan.removeMoved) {
        return adds;
    }

    const touched = new Set(picked.map((line) => line.source));
    const edit = defined({
        ref: item.id,
        ifRev: item.rev,
        acceptance: touched.has("acceptance") ? without(item.acceptance, "acceptance", plan.picked) : undefined,
        body: touched.has("body") ? without(item.body, "body", plan.picked) : undefined,
    });

    return [...adds, { method: "edit", params: edit }];
}

function joinLines(lines: readonly SplitLine[], source: SplitSource): string | undefined {
    return trimBlankLines(lines.filter((line) => line.source === source).map((line) => line.text));
}

/** The lines as one text without blank lines at its ends; the indentation of the first line that says something stays. */
function trimBlankLines(lines: readonly string[]): string | undefined {
    const from = lines.findIndex((line) => line.trim() !== "");

    if (from === -1) {
        return undefined;
    }

    const to = lines.findLastIndex((line) => line.trim() !== "");
    return lines.slice(from, to + 1).join("\n");
}
