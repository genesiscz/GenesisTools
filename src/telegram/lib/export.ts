import { formatDateTime, formatLocalDate, formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import type { MessageRow } from "./types";

export type ExportFormat = "json" | "csv" | "txt" | "md";

export const VALID_EXPORT_FORMATS: ExportFormat[] = ["json", "csv", "txt", "md"];

/** A stored row. SELECT * on the current schema also returns is_deleted, which only the md format reads. */
export type ExportRow = MessageRow & { is_deleted?: number };

/**
 * Writes one export a page of rows at a time, so a large chat is never held whole: start() once, rows() for each page
 * in order, end() once; the concatenation is the file. senderNames (sender_id to name) marks a group or a channel: the
 * md format then names the sender of each incoming message.
 */
export interface ExportStream {
    start(): string;
    rows(rows: ExportRow[]): string;
    end(): string;
}

export interface ExportStreamOptions {
    format: ExportFormat;
    title: string;
    senderNames?: Map<string, string>;
}

/** The whole export of these rows in one string; exportAllChats streams the same text page by page. */
export function formatMessages(
    messages: ExportRow[],
    format: ExportFormat,
    contactName: string,
    senderNames?: Map<string, string>
): string {
    const stream = createExportStream({ format, title: contactName, senderNames });
    return stream.start() + stream.rows(messages) + stream.end();
}

export function createExportStream(options: ExportStreamOptions): ExportStream {
    switch (options.format) {
        case "json":
            return jsonStream();

        case "csv":
            return csvStream();

        case "txt":
            return txtStream(options.title);

        case "md":
            return markdownStream(options.title, options.senderNames);
    }
}

/** The same text as SafeJSON.stringify(rows, null, 2), one row at a time. */
function jsonStream(): ExportStream {
    let first = true;

    return {
        start: () => "",
        rows: (rows) =>
            rows
                .map((row) => {
                    const item = SafeJSON.stringify(row, null, 2).replace(/\n/g, "\n  ");
                    const prefix = first ? "[\n  " : ",\n  ";
                    first = false;
                    return prefix + item;
                })
                .join(""),
        end: () => (first ? "[]" : "\n]"),
    };
}

/**
 * A CSV cell that a spreadsheet shows as text: a value that starts with =, +, -, @, a tab or a carriage return would be
 * read as a formula, so it gets a leading apostrophe (the OWASP CSV injection rule). Quotes are doubled.
 */
export function csvCell(value: string): string {
    const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return safe.replace(/"/g, '""');
}

function csvStream(): ExportStream {
    return {
        start: () => "id,date,sender,direction,text,media",
        rows: (rows) =>
            rows
                .map((m) => {
                    const direction = m.is_outgoing ? "sent" : "received";
                    const text = csvCell((m.text ?? "").replace(/\n/g, "\\n"));
                    const media = csvCell(m.media_desc ?? "");
                    return `\n${m.id},"${m.date_iso}","${m.sender_id ?? ""}","${direction}","${text}","${media}"`;
                })
                .join(""),
        end: () => "",
    };
}

function txtStream(contactName: string): ExportStream {
    let first = true;

    return {
        start: () => "",
        rows: (rows) =>
            rows
                .map((m) => {
                    const date = new Date(m.date_unix * 1000);
                    const dateStr = formatDateTime(date, { absolute: "datetime" });
                    const direction = m.is_outgoing ? "You" : contactName;
                    const text = m.text || m.media_desc || "(no content)";
                    const line = `${first ? "" : "\n"}[${dateStr}] ${direction}: ${text}`;
                    first = false;
                    return line;
                })
                .join(""),
        end: () => "",
    };
}

/**
 * # title, one ## heading per local day, one list item per message; a multi-line text stays inside its item.
 * With senderNames (a group or a channel) an incoming message names its sender, and `user <sender_id>` when the name is
 * unknown. Every text from Telegram (title, names, message text, media description) is escaped, so a message such as
 * "Use <token> here" or "*bold*" renders as written.
 */
function markdownStream(title: string, senderNames: Map<string, string> | undefined): ExportStream {
    let currentDay: string | null = null;

    return {
        start: () => `# ${escapeMarkdown(title)}`,
        rows: (rows) => {
            const lines: string[] = [];

            for (const message of rows) {
                const date = new Date(message.date_unix * 1000);
                const day = formatLocalDate(date);

                if (day !== currentDay) {
                    currentDay = day;
                    lines.push("", `## ${day}`, "");
                }

                const time = formatLocalDateTimeStamp(date, { seconds: false }).slice(day.length + 1);
                const sender = message.is_outgoing ? "You" : escapeMarkdown(incomingLabel(message, title, senderNames));
                lines.push(`- ${time} **${sender}**: ${markdownBody(message)}`);
            }

            return lines.map((line) => `\n${line}`).join("");
        },
        end: () => "\n",
    };
}

/** Backslash-escapes every ASCII punctuation character, which CommonMark allows for each of them. */
export function escapeMarkdown(text: string): string {
    return text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

function incomingLabel(message: ExportRow, title: string, senderNames: Map<string, string> | undefined): string {
    if (!senderNames || !message.sender_id) {
        return title;
    }

    return senderNames.get(message.sender_id) ?? `user ${message.sender_id}`;
}

function markdownBody(message: ExportRow): string {
    const parts: string[] = [];

    if (message.text) {
        parts.push(escapeMarkdown(message.text).replace(/\r?\n/g, "\n  "));
    }

    if (message.media_desc) {
        parts.push(`_[${escapeMarkdown(message.media_desc)}]_`);
    }

    if (message.is_deleted) {
        parts.push("~~deleted~~");
    }

    return parts.length > 0 ? parts.join(" ") : "(no content)";
}
