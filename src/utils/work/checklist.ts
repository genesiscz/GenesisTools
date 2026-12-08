/**
 * Task list lines of a markdown text ("- [ ] keyboard", "1. [x] docs"), the way GFM renders them as checkboxes:
 * outside code fences, in a list item, maybe quoted. A tick rewrites that one line and nothing else.
 */

const TASK = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])(?=[ \t])/;
const FENCE = /^\s*(?:>\s*)*(`{3,}|~{3,})/;

export interface ChecklistLine {
    /** The line of the text, from 0. */
    line: number;
    done: boolean;
    text: string;
}

export interface Checklist {
    items: ChecklistLine[];
    done: number;
    total: number;
}

export function checklistOf(markdown: string | undefined | null): Checklist {
    const items: ChecklistLine[] = [];
    let fence: string | null = null;

    (markdown ?? "").split("\n").forEach((raw, line) => {
        const opened = FENCE.exec(raw);

        if (opened !== null) {
            const mark = opened[1].slice(0, 3);

            if (fence === null) {
                fence = mark;
            } else if (fence === mark) {
                fence = null;
            }

            return;
        }

        if (fence !== null) {
            return;
        }

        const task = TASK.exec(raw);

        if (task !== null) {
            items.push({ line, done: task[2] !== " ", text: raw.slice(task[0].length).trim() });
        }
    });

    return { items, done: items.filter((item) => item.done).length, total: items.length };
}

/** The text with the task at `index` (in the order the text holds them) ticked or not; null when there is no such task. */
export function setTask(markdown: string, index: number, done: boolean): string | null {
    const target = checklistOf(markdown).items[index];

    if (target === undefined) {
        return null;
    }

    const lines = markdown.split("\n");
    lines[target.line] = lines[target.line].replace(
        TASK,
        (_whole, head: string, _mark: string, tail: string) => `${head}${done ? "x" : " "}${tail}`
    );
    return lines.join("\n");
}

export interface ChecklistCount {
    done: number;
    total: number;
}

/** The ticked and all task lines of a text, for a row or a card; undefined for a text without a task list. */
export function checklistCount(markdown: string | undefined | null): ChecklistCount | undefined {
    const { done, total } = checklistOf(markdown);
    return total === 0 ? undefined : { done, total };
}

/** "2 of 3", or undefined for a text without a task list. */
export function checklistLabel(list: Checklist): string | undefined {
    return list.total === 0 ? undefined : `${list.done} of ${list.total}`;
}
