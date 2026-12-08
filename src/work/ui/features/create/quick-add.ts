/**
 * Quick add: one line of text with inline tokens becomes the fields of a new item. "Retry the webhook #billing
 * !high ^fri @ana ~3h /bug >w_ab12" is a bug titled "Retry the webhook", tagged billing, high, due Friday, for ana,
 * three hours, under w_ab12. A token that does not parse stays in the title as typed, so nothing is lost.
 */
import { parseDateInput } from "@app/work/ui/lib/dates";
import { ITEM_TYPES, type ItemType, SEVERITIES, type Severity } from "@genesiscz/utils/work/model/vocab";

export type QuickTokenKind = "tag" | "severity" | "due" | "for" | "parent" | "estimate" | "type";

export interface QuickToken {
    kind: QuickTokenKind;
    /** The token as typed ("#billing"), so a chip can take it out of the text again. */
    token: string;
    /** The value it sets: the tag, the severity, the day, the person, the parent query, the hours, the type. */
    value: string;
}

export interface QuickAdd {
    title: string;
    tags: string[];
    severity?: Severity;
    due?: string;
    for?: string;
    /** A ref or the words of a title; the dialog resolves it to an item. */
    parent?: string;
    estimate?: number;
    type?: ItemType;
    tokens: QuickToken[];
}

const SEVERITY_BY_NUMBER: Record<string, Severity> = { "1": "critical", "2": "high", "3": "medium", "4": "low" };
const HOURS_PER_DAY = 8;

function isSeverity(value: string): value is Severity {
    return (SEVERITIES as readonly string[]).includes(value);
}

function isItemType(value: string): value is ItemType {
    return (ITEM_TYPES as readonly string[]).includes(value);
}

/** Hours from "3h", "90m", "2d" (8 h a day), "1.5" (hours); undefined for anything else. */
export function parseEstimate(text: string): number | undefined {
    const match = /^(\d+(?:[.,]\d+)?)\s*(h|m|d)?$/i.exec(text.trim());

    if (match === null || match[1] === undefined) {
        return undefined;
    }

    const amount = Number(match[1].replace(",", "."));
    const unit = (match[2] ?? "h").toLowerCase();
    const hours = unit === "m" ? amount / 60 : unit === "d" ? amount * HOURS_PER_DAY : amount;
    return Number.isFinite(hours) ? Math.round(hours * 100) / 100 : undefined;
}

/** The meaning of one word, or undefined when it is plain title text. */
function tokenOf(word: string, today: Date): QuickToken | undefined {
    if (word.length < 2) {
        return undefined;
    }

    const sign = word[0];
    const rest = word.slice(1);

    if (sign === "#") {
        return { kind: "tag", token: word, value: rest };
    }

    if (sign === "@") {
        return { kind: "for", token: word, value: rest };
    }

    if (sign === ">") {
        return { kind: "parent", token: word, value: rest };
    }

    if (sign === "!") {
        const severity = SEVERITY_BY_NUMBER[rest] ?? rest.toLowerCase();
        return isSeverity(severity) ? { kind: "severity", token: word, value: severity } : undefined;
    }

    if (sign === "/") {
        const type = rest.toLowerCase();
        return isItemType(type) ? { kind: "type", token: word, value: type } : undefined;
    }

    if (sign === "~") {
        const hours = parseEstimate(rest);
        return hours === undefined ? undefined : { kind: "estimate", token: word, value: String(hours) };
    }

    if (sign === "^") {
        // A token has no spaces, so "next_mon" or "next-mon" stands for "next mon".
        const day = parseDateInput(rest.replace(/[_]/g, " ").replace(/^(next|this)-/i, "$1 "), today);
        return typeof day === "string" ? { kind: "due", token: word, value: day } : undefined;
    }

    return undefined;
}

/** Splits a quick-add line into its title and its fields. The last token of a kind that holds one value wins. */
export function parseQuickAdd(text: string, today: Date = new Date()): QuickAdd {
    const words = text.split(/\s+/).filter((word) => word !== "");
    const title: string[] = [];
    const tokens: QuickToken[] = [];
    const result: QuickAdd = { title: "", tags: [], tokens };

    for (const word of words) {
        const token = tokenOf(word, today);

        if (token === undefined) {
            title.push(word);
            continue;
        }

        tokens.push(token);

        switch (token.kind) {
            case "tag":
                if (!result.tags.some((tag) => tag.toLowerCase() === token.value.toLowerCase())) {
                    result.tags.push(token.value);
                }
                break;
            case "severity":
                result.severity = isSeverity(token.value) ? token.value : undefined;
                break;
            case "type":
                result.type = isItemType(token.value) ? token.value : undefined;
                break;
            case "due":
                result.due = token.value;
                break;
            case "for":
                result.for = token.value;
                break;
            case "parent":
                result.parent = token.value;
                break;
            case "estimate":
                result.estimate = Number(token.value);
                break;
        }
    }

    result.title = title.join(" ");
    return result;
}

/** The text without one token, as a chip's remove button needs it. */
export function withoutToken(text: string, token: string): string {
    const words = text.split(/(\s+)/);
    const at = words.indexOf(token);

    if (at === -1) {
        return text;
    }

    words.splice(at, 1);
    return words
        .join("")
        .replace(/\s{2,}/g, " ")
        .trim();
}
