/**
 * "Convert to…" (M1-17): what a type change does, said before it happens. The words come from the store's field rules
 * for the new type, the item's own fields, its parent and its children; the change itself is one `edit`.
 */
import type { FieldRule } from "./replies";

/** How high a type sits in the plan tree: an epic holds features, a feature holds tasks. */
const TYPE_LEVEL: Partial<Record<string, number>> = { epic: 3, handoff: 3, feature: 2 };

export function levelOf(type: string): number {
    return TYPE_LEVEL[type] ?? 1;
}

const FIELD_WORD: Record<string, string> = {
    where: "where",
    why: "why",
    userSees: "what a user sees",
    cost: "cost",
    measured: "measured",
    acceptance: "acceptance",
    severity: "severity",
    due: "due day",
    start: "start day",
    estimate: "estimate",
};

export interface ConvertInput {
    from: string;
    to: string;
    /** The word for a type: "task", "feature". */
    label: (type: string) => string;
    parentType?: string;
    childTypes: readonly string[];
    /** The field rules of the new type. */
    rules: readonly FieldRule[];
    /** The fields the item has a value for. */
    filled: ReadonlySet<string>;
}

/** "a feature", "an epic". */
export function withArticle(word: string): string {
    return `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;
}

function list(words: readonly string[]): string {
    return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function count(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`;
}

/** One sentence per consequence, the most important first. */
export function convertNotes(input: ConvertInput): string[] {
    const { from, to, label } = input;

    if (from === to) {
        return [`It already is ${withArticle(label(to))}.`];
    }

    const notes: string[] = [];
    const empty = (level: string) =>
        input.rules
            .filter((rule) => rule.level === level && !input.filled.has(rule.field))
            .map((rule) => FIELD_WORD[rule.field] ?? rule.field);
    const required = empty("required");
    const recommended = empty("recommended");

    if (required.length > 0) {
        notes.push(
            `${count(required.length, "required field is", "required fields are")} empty: ${list(required)}. The store refuses the change until they are filled.`
        );
    }

    if (recommended.length > 0) {
        notes.push(
            `${count(recommended.length, "recommended field appears", "recommended fields appear")}: ${list(recommended)}.`
        );
    }

    const level = levelOf(to);

    if (input.parentType !== undefined && level > 1 && levelOf(input.parentType) <= level) {
        notes.push(
            `Its parent is ${withArticle(label(input.parentType))}: the tree will have ${withArticle(label(to))} under ${withArticle(label(input.parentType))}.`
        );
    }

    const higher = [...new Set(input.childTypes.filter((type) => levelOf(type) > 1 && levelOf(type) >= level))];

    if (higher.length > 0) {
        notes.push(
            `It has ${withArticle(list(higher.map(label)))} below it, which then sits under ${withArticle(label(to))}.`
        );
    }

    if (input.childTypes.length > 0 && levelOf(from) > 1 && level === 1) {
        notes.push(
            `Its ${count(input.childTypes.length, "child stays", "children stay")} under it; on the board it leaves the row of containers.`
        );
    }

    notes.push(`The type lanes, the type filter and the type column show it as ${withArticle(label(to))}.`);
    return notes;
}

/** The type a convert dialog starts with: a task grows into a feature, everything else becomes a task. */
export function defaultConvertTarget(from: string): string {
    return from === "task" ? "feature" : "task";
}

/** "Promote to epic" is offered for an item with this many children or more. */
export const PROMOTE_CHILDREN = 3;
