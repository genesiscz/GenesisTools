/**
 * Mail.app: a mail of a person that waits for the owner's answer. Fixed rules over Mail's own index, so no model reads a
 * mail, and `personal` keeps it so. The text of a mail is never opened. The answer that he sends ends the item.
 */
import { routerLink } from "@genesiscz/utils/browser-router/router-link";
import { macosPermissionsCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { MacDatabaseError } from "@genesiscz/utils/macos/MacDatabase";
import type { WaitingMail } from "@genesiscz/utils/macos/mail/waiting";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Blocked, Integration } from "@genesiscz/utils/work/integrations/types";
import { z } from "zod";
import { aliasesSchema, mailKind, messageAddress } from "../../triggers/mail";
import { type MailReader, openMail, ownerAddresses } from "../../triggers/mail/reader";

const DAY = 86_400;

const settingsSchema = z.strictObject({
    /** So many days without an answer make an item. */
    days: z.number().int().min(1).max(30).default(1),
    me: aliasesSchema,
    /** Off: the item names the person and the account, and not the subject. */
    subjects: z.boolean().default(true),
});

/** Opens the mail in Mail; null when a click would open nothing on this Mac. */
function link(rowid: number): string | null {
    return routerLink({
        preset: "mail",
        action: "show",
        data: { rowid },
        render: ({ link: url }) => url,
        fallback: () => null,
    }).result;
}

function blockedBy(error: unknown): Blocked | null {
    if (!(error instanceof MacDatabaseError)) {
        return null;
    }

    // macOS answers "there is no such file" to a process without the grant too, so both name the grant.
    const setUp =
        error.code === "no-access" ? "" : " If Mail was never set up, add an account in Mail and let it download.";
    return {
        kind: "blocked",
        code: "grant-missing",
        reason:
            error.code === "no-access"
                ? "macOS does not let this process read Mail."
                : "Mail has no message index on this Mac, or this process may not see it.",
        fix: { command: macosPermissionsCommand(), sentence: `Give GenesisTools Full Disk Access.${setUp}` },
    };
}

interface Waiting extends WaitingMail {
    /** The address of the account that got it. */
    to: string;
    url: string | null;
}

export function mailIntegration(
    open: () => Promise<MailReader> = openMail,
    linkTo: (rowid: number) => string | null = link
): Integration<"mail"> {
    return defineIntegration({
        id: "mail",
        label: "Mail",
        glyph: "mail",
        privacy: "personal",
        settings: settingsSchema,
        evidence: { answer: mailKind(open) },
        reads: {
            everyMinutes: 30,
            scopes: "named",
            cursor: z.strictObject({ row: z.number().int().nonnegative() }),
            async read({ settings: { days, me }, cursor, from, named, looking, limit }) {
                let mail: MailReader | undefined;

                try {
                    mail = await open();
                    const accounts = await mail.accounts();
                    // From every account: else his own mail from an account that is not read looks like a stranger's.
                    const own = await ownerAddresses(mail, me);
                    const namedIds = new Set([...accounts].filter(([, to]) => named.has(to)).map(([id]) => id));
                    const ask = {
                        own,
                        accounts: looking ? null : namedIds,
                        after: cursor?.row ?? null,
                        from,
                        waitSeconds: days * DAY,
                        limit,
                    };
                    const { mails, end, more } = mail.waiting(ask);
                    const things = mails.map((found) => {
                        const to = accounts.get(found.account) ?? null;
                        const raw: Waiting = { ...found, to: to ?? found.account, url: linkTo(found.rowid) };
                        const at = new Date(found.sentAt * 1000).toISOString();
                        return { id: found.waitId, after: { row: found.rowid }, scope: to, at, raw };
                    });
                    return { kind: "page", things, unreadable: [], end: end === null ? null : { row: end }, more };
                } catch (error) {
                    const blocked = blockedBy(error);

                    if (blocked !== null) {
                        return blocked;
                    }

                    throw error;
                } finally {
                    mail?.close();
                }
            },
            find({ waitId: id, formerly, sender, subject, sentAt, to, url, known }, { subjects }) {
                if (!known) {
                    return [{ kind: "withheld", id, why: "stranger" }];
                }

                const name = sender.name ?? sender.address;
                const place = subjects && subject !== "" ? subject : to;
                return [
                    {
                        kind: "item",
                        id,
                        formerly,
                        title: place === to ? `Reply to ${name}` : `Reply: ${subject}`,
                        type: "task",
                        said: {
                            who: { name, self: false },
                            place,
                            quote: null,
                            link: url,
                            remote: null,
                            at: new Date(sentAt * 1000).toISOString(),
                        },
                        // The item is the answer itself, so the answer ends it (and one Undo opens it again).
                        watch: { kind: "answer", target: messageAddress(id), on: "answered", effect: "finish" },
                    },
                ];
            },
        },
    });
}
