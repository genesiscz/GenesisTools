import { formatDateTime, formatLocalDate, formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import type { MessageRow } from "./types";

export type ExportFormat = "json" | "csv" | "txt" | "md";

export const VALID_EXPORT_FORMATS: ExportFormat[] = ["json", "csv", "txt", "md"];

/** A stored row. SELECT * on the current schema also returns is_deleted, which only the md format reads. */
export type ExportRow = MessageRow & { is_deleted?: number };

export function formatMessages(messages: ExportRow[], format: ExportFormat, contactName: string): string {
    switch (format) {
        case "json":
            return SafeJSON.stringify(messages, null, 2);

        case "csv": {
            const header = "id,date,sender,direction,text,media";
            const rows = messages.map((m) => {
                const direction = m.is_outgoing ? "sent" : "received";
                const text = (m.text ?? "").replace(/"/g, '""').replace(/\n/g, "\\n");
                const media = (m.media_desc ?? "").replace(/"/g, '""');
                return `${m.id},"${m.date_iso}","${m.sender_id ?? ""}","${direction}","${text}","${media}"`;
            });
            return [header, ...rows].join("\n");
        }

        case "txt": {
            const lines = messages.map((m) => {
                const date = new Date(m.date_unix * 1000);
                const dateStr = formatDateTime(date, { absolute: "datetime" });
                const direction = m.is_outgoing ? "You" : contactName;
                const text = m.text || m.media_desc || "(no content)";
                return `[${dateStr}] ${direction}: ${text}`;
            });
            return lines.join("\n");
        }

        case "md":
            return formatMarkdown(messages, contactName);
    }
}

/** # title, one ## heading per local day, one list item per message; a multi-line text stays inside its item. */
function formatMarkdown(messages: ExportRow[], title: string): string {
    const lines = [`# ${title}`];
    let currentDay: string | null = null;

    for (const message of messages) {
        const date = new Date(message.date_unix * 1000);
        const day = formatLocalDate(date);

        if (day !== currentDay) {
            currentDay = day;
            lines.push("", `## ${day}`, "");
        }

        const time = formatLocalDateTimeStamp(date, { seconds: false }).slice(day.length + 1);
        const sender = message.is_outgoing ? "You" : title;
        lines.push(`- ${time} **${sender}**: ${markdownBody(message)}`);
    }

    return `${lines.join("\n")}\n`;
}

function markdownBody(message: ExportRow): string {
    const parts: string[] = [];

    if (message.text) {
        parts.push(message.text.replace(/\r?\n/g, "\n  "));
    }

    if (message.media_desc) {
        parts.push(`_[${message.media_desc}]_`);
    }

    if (message.is_deleted) {
        parts.push("~~deleted~~");
    }

    return parts.length > 0 ? parts.join(" ") : "(no content)";
}
