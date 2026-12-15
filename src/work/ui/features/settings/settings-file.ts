/**
 * The settings file that Export writes and Import reads on the Settings page: every server document the page owns
 * (the settings, the label looks, the saved views, the templates, the widget inbox switches), each under its store
 * key, with a format name and a version. Version 1 held the settings document alone, as `{ key: "web.settings",
 * value }` or as the bare document; it still reads. Triggers and reminders are not in it: they belong to the machine.
 */
import { WEB_SETTINGS_KEY } from "@app/work/ui/lib/settings";

export const SETTINGS_FILE_FORMAT = "work-web-settings";
export const SETTINGS_FILE_VERSION = 2;

export interface SettingsFile {
    format: typeof SETTINGS_FILE_FORMAT;
    version: number;
    exportedAt: string;
    /** Store key ("web.labels") to its document. */
    documents: Record<string, unknown>;
}

/** A file read back: the documents this dashboard keeps, and the keys it does not know. */
export interface ReadSettingsFile {
    version: number;
    documents: Record<string, unknown>;
    unknown: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildSettingsFile(documents: Record<string, unknown>, exportedAt: string): SettingsFile {
    return { format: SETTINGS_FILE_FORMAT, version: SETTINGS_FILE_VERSION, exportedAt, documents };
}

/** The documents of a parsed file; throws when it is no settings file of this dashboard, of any version. */
export function readSettingsFile(raw: unknown, known: readonly string[]): ReadSettingsFile {
    if (!isRecord(raw)) {
        throw new Error("The file holds no object.");
    }

    if (raw.format === SETTINGS_FILE_FORMAT && isRecord(raw.documents)) {
        const documents: Record<string, unknown> = {};
        const unknown: string[] = [];

        for (const [key, value] of Object.entries(raw.documents)) {
            if (known.includes(key)) {
                documents[key] = value;
            } else {
                unknown.push(key);
            }
        }

        const version = typeof raw.version === "number" ? raw.version : SETTINGS_FILE_VERSION;
        return { version, documents, unknown };
    }

    // Version 1: the settings document under its key, or the bare document.
    if (raw.key === WEB_SETTINGS_KEY && "value" in raw) {
        return { version: 1, documents: { [WEB_SETTINGS_KEY]: raw.value }, unknown: [] };
    }

    if (isRecord(raw.global)) {
        return { version: 1, documents: { [WEB_SETTINGS_KEY]: raw }, unknown: [] };
    }

    throw new Error("The file holds no settings.");
}

/** "a", "a and b", "a, b and c". */
export function joinWords(words: readonly string[]): string {
    if (words.length <= 1) {
        return words.join("");
    }

    return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** "1 saved view", "3 saved views". */
export function countWords(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`;
}

/** The note after an import: what came in, what stayed as it was and why, in that order. */
export function importNote(input: {
    file: string;
    version: number;
    /** The words of each document written ("the label looks of 4 labels"). */
    brought: readonly string[];
    /** The words of each document the page keeps that the file has none of. */
    missing: readonly string[];
    /** Keys in the file this dashboard does not know. */
    unknown: readonly string[];
    /** The words of each document the work store refused. */
    failed: readonly string[];
}): string[] {
    const lines =
        input.brought.length > 0
            ? [`Read from ${input.file}: ${joinWords(input.brought)}.`]
            : [`${input.file} held nothing to read; nothing changed.`];

    if (input.missing.length > 0) {
        const older = input.version < SETTINGS_FILE_VERSION ? "An older export. " : "";
        lines.push(`${older}Not in the file, so yours stay as they are: ${joinWords(input.missing)}.`);
    }

    if (input.unknown.length > 0) {
        lines.push(`Left out, this dashboard does not know them: ${input.unknown.join(", ")}.`);
    }

    if (input.failed.length > 0) {
        lines.push(`Not written, the work store refused them: ${joinWords(input.failed)}.`);
    }

    lines.push("Triggers and reminders stay as they are: they belong to this machine, not to a settings file.");
    return lines;
}
