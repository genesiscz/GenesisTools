import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatCount } from "@genesiscz/utils/format";
import { macosPermissionsCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { MacDatabaseError } from "@genesiscz/utils/macos/MacDatabase";
import type { MailMessageRow } from "@genesiscz/utils/macos/mail/types";
import type { BrainSource } from "../types";
import { mailLink } from "./links";

export const mailSource: BrainSource = {
    label: "Mail",
    reads: "subjects and people of Mail.app, never the text of a mail",
    models: false,
    days: 365,
    async find({ terms, since, until }) {
        const { MailDatabase } = await import("@genesiscz/utils/macos/MailDatabase");
        const db = new MailDatabase();

        try {
            const pages = await Promise.all(
                terms.map(({ word, find }) =>
                    db.searchMessages({
                        // Mail's own text is not folded, so the word keeps its accents and loses its ending only.
                        query: word.slice(0, find.length),
                        ...(since ? { from: since } : {}),
                        ...(until ? { to: until } : {}),
                    })
                )
            );
            const rows = new Map<number, MailMessageRow>(pages.flat().map((row) => [row.rowid, row]));
            return {
                passages: [...rows.values()].map((row) => ({
                    title: row.subject || "(no subject)",
                    text: `${row.senderName ?? ""} ${row.senderAddress ?? ""}`.trim(),
                    by: row.senderName || row.senderAddress,
                    at: new Date(row.dateSent * 1000).toISOString(),
                    project: null,
                    url: mailLink(row.rowid),
                    command: toolCommand("macos", "mail", "show", String(row.rowid)),
                })),
                scope: `${formatCount(rows.size, "mail")} with one of the words`,
            };
        } catch (error) {
            if (error instanceof MacDatabaseError) {
                return {
                    blocked: "macOS does not let this process read Mail, or Mail has no messages here.",
                    fix: `See the grants: ${macosPermissionsCommand()}`,
                };
            }

            throw error;
        } finally {
            db.close();
        }
    },
};
