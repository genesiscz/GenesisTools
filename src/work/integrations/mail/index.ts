/**
 * Mail.app: the few mails that need the owner. Rules leave out what no reader has to see (`mail/incoming.ts`), and the
 * model that he chose reads the rest: a part of the text, with the facts that tell a mail for him from a mailing. With no
 * model, only one rule makes an item: a mail of a person he knows that waits for his answer. Then no text is opened.
 */
import { routerLink } from "@genesiscz/utils/browser-router/router-link";
import { macosPermissionsCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { MacDatabaseError } from "@genesiscz/utils/macos/MacDatabase";
import { type IncomingMail, mailGist } from "@genesiscz/utils/macos/mail/incoming";
import type { WaitingMail } from "@genesiscz/utils/macos/mail/waiting";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";
import { runningNames } from "@genesiscz/utils/process/processes";
import { clipOneLine } from "@genesiscz/utils/string";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Blocked, Finding, Integration, Watch } from "@genesiscz/utils/work/integrations/types";
import { z } from "zod";
import { aliasesSchema, mailKind, messageAddress } from "../../triggers/mail";
import { type MailReader, openMail, ownerAddresses } from "../../triggers/mail/reader";

const DAY = 86_400;
/** `open` hands the start to macOS and ends, so a longer wait means that it hangs. */
const START_LIMIT_MS = 10_000;

const settingsSchema = z.strictObject({
    me: aliasesSchema,
    /** Senders that no reader sees: an address, or a domain. These two have an integration of their own. */
    never: z.array(z.string().min(3)).max(200).default(["notifications@github.com", "azuredevops@microsoft.com"]),
    /** Starts Mail behind the other windows when it is closed: a closed Mail gets no new mail. */
    startMail: z.boolean().default(false),
    /** While no model reads: so many days without an answer make an item. */
    days: z.number().int().min(1).max(30).default(1),
    /** While no model reads. Off: the item names the person and the account, and not the subject. */
    subjects: z.boolean().default(true),
});
type Settings = z.output<typeof settingsSchema>;

const TASK = `Each row is a mail that the owner got. "text" begins with what is known about the sender. Most mails need nothing from him.
mine is true when the owner has to do something because of this mail: answer a person who asks or waits, pay, sign, confirm, send or decide something, renew what ends, repair a thing of his that fails or will stop, or be somewhere on a day.
mine is false for a newsletter, an offer, a survey, an invitation to buy, a receipt, a bill that is paid by itself, a parcel on its way, a sign-in code, a sign-in that he did himself, a notice that only tells, a notice of a tool about work that others do, thanks, and a mail to a group in which somebody else is asked.
mine is false when he already has a task from this sender about the same thing, and the mail only says it again.
A mail that threatens or promises a prize and does not fit its sender's address is a fraud: mine is false.
When in doubt about a person who writes to him alone, mine is true. When in doubt about a mailing or a machine, mine is false.`;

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

/** The address of the account that got a mail, and the link that opens it. */
interface Place {
    to: string;
    url: string | null;
}
type Raw =
    | (Place & { by: "rules"; mail: WaitingMail })
    /** text: null when Mail holds none on this Mac, or while nobody reads it. */
    | (Place & { by: "model"; mail: IncomingMail; text: string | null });

const nameOf = ({ sender }: WaitingMail | IncomingMail) => sender.name ?? sender.address;

/** The answer that he sends ends the item (and one Undo opens it again). */
const answered = (messageId: string): Watch<"answer"> => ({
    kind: "answer",
    target: messageAddress(messageId),
    on: "answered",
    effect: "finish",
});

const saidOf = (mail: WaitingMail | IncomingMail, { place, url }: { place: string; url: string | null }) => ({
    who: { name: nameOf(mail), self: false },
    place,
    quote: null,
    link: url,
    remote: null,
    at: new Date(mail.sentAt * 1000).toISOString(),
});

function byRules({ mail, to, url }: Raw & { by: "rules" }, { subjects }: Settings): Finding<"answer"> {
    const { waitId: id, subject, known } = mail;

    if (!known) {
        return { kind: "withheld", id, why: "stranger" };
    }

    const place = subjects && subject !== "" ? subject : to;
    return {
        kind: "item",
        id,
        title: place === to ? `Reply to ${nameOf(mail)}` : `Reply: ${subject}`,
        type: "task",
        said: saidOf(mail, { place, url }),
        watch: answered(id),
    };
}

const SUBJECT_SHOWN = 80;
/** The sender wrote this subject too, so it must not look like one more fact. */
const plain = (subject: string) => clipOneLine(subject.replace(/["[\];]/g, " "), SUBJECT_SHOWN);

const times = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;
const FROM = { person: "a person", mailing: "a mailing with many readers", machine: "a machine" };
const NAMES = { to: "sent to him", copy: "he is only in copy", none: "it does not name him" };

function factsOf({ from, names, written, recent, dropped, flagged, standing }: IncomingMail): string {
    return [
        FROM[from],
        NAMES[names],
        written === 0 ? "he never wrote to this address" : `he wrote ${times(written, "mail")} to this address`,
        `${times(recent, "mail")} from it in 90 days`,
        ...(dropped > 0 ? [`he threw away ${times(dropped, "task")} from it`] : []),
        ...(flagged ? ["he marked this mail with a flag"] : []),
        ...standing.map((subject) => `he already has a task from it: "${plain(subject)}"`),
    ].join("; ");
}

function byModel({ mail, to, url, text }: Raw & { by: "model" }): Finding<"answer"> {
    const { id, subject, sender, from } = mail;
    const words = text === null ? "(the text is not on this Mac)" : mailGist(text);
    const writer = sender.name === null ? sender.address : `${sender.name} <${sender.address}>`;
    return {
        kind: "maybe",
        id,
        title: subject === "" ? `Mail of ${nameOf(mail)}` : subject,
        text: `[${factsOf(mail)}]\nFrom: ${writer}\n${words}`,
        said: saidOf(mail, { place: subject === "" ? to : subject, url }),
        ...(from === "person" ? { watch: answered(id) } : {}),
        otherwise: "no-reader",
    };
}

export interface MailApp {
    runs(): boolean;
    /** Behind the other windows. It throws when Mail did not start. */
    start(signal: AbortSignal): Promise<void>;
}

const mailApp: MailApp = {
    runs: () => runningNames(["Mail"]).size > 0,
    async start(signal) {
        const { status, stderr, error } = await boundedCommand({
            command: ["open", "-g", "-j", "-b", "com.apple.mail"],
            timeoutMs: START_LIMIT_MS,
            signal,
        });

        if (error !== undefined || status !== 0) {
            const why = error?.message ?? (stderr.trim() || `open ended with ${status}`);
            throw new Error(`Mail did not start: ${why}`);
        }
    },
};

export function mailIntegration(
    open: () => Promise<MailReader> = openMail,
    linkTo: (rowid: number) => string | null = link,
    app: MailApp = mailApp
): Integration<"mail"> {
    return defineIntegration({
        id: "mail",
        label: "Mail",
        glyph: "mail",
        privacy: "personal",
        settings: settingsSchema,
        evidence: { answer: mailKind(open) },
        reads: {
            everyMinutes: 60,
            scopes: "named",
            ai: { by: "account", does: "finds the mails that need you, from a part of their text", task: TASK },
            cursor: z.strictObject({ row: z.number().int().nonnegative() }),
            async refresh(signal, { startMail }) {
                if (app.runs()) {
                    return;
                }

                if (startMail) {
                    await app.start(signal);
                    throw new Error("Mail was closed and starts now, so its new mail comes with the next read.");
                }

                throw new Error("Mail is closed, and only an open Mail gets new mail. Open it, or turn on startMail.");
            },
            async read({ settings: { days, me, never }, cursor, from, named, model, outcomes, limit }) {
                let mail: MailReader | undefined;

                try {
                    mail = await open();
                    const accounts = await mail.accounts();
                    const own = await ownerAddresses(mail, me);
                    const after = cursor?.row ?? null;
                    const unwanted = never.map((one) => one.toLowerCase());
                    const thingOf = (id: string, raw: Raw) => ({
                        id,
                        after: { row: raw.mail.rowid },
                        scope: accounts.get(raw.mail.account) ?? null,
                        at: new Date(raw.mail.sentAt * 1000).toISOString(),
                        raw,
                    });
                    const placeOf = ({ account, rowid }: WaitingMail | IncomingMail) => ({
                        to: accounts.get(account) ?? account,
                        url: linkTo(rowid),
                    });

                    if (model === "none") {
                        const { mails, end, more } = mail.waiting({
                            own,
                            after,
                            from,
                            waitSeconds: days * DAY,
                            never: unwanted,
                            limit,
                        });
                        const things = mails.map((one) =>
                            thingOf(one.waitId, { by: "rules", mail: one, ...placeOf(one) })
                        );
                        return { kind: "page", things, unreadable: [], end: end === null ? null : { row: end }, more };
                    }

                    const { mails, skipped, end, more } = mail.incoming({
                        own,
                        accounts: new Set([...accounts].filter(([, address]) => named.has(address)).map(([id]) => id)),
                        never: unwanted,
                        outcomes,
                        after,
                        since: from,
                        limit,
                    });
                    const opened = mails.filter(({ account }) => named.has(accounts.get(account) ?? ""));
                    const texts = model === "reads" ? await mail.texts(opened.map(({ rowid }) => rowid)) : new Map();
                    const things = mails.map((one) =>
                        thingOf(one.messageId, {
                            by: "model",
                            mail: one,
                            text: texts.get(one.rowid) ?? null,
                            ...placeOf(one),
                        })
                    );
                    return {
                        kind: "page",
                        things,
                        unreadable: [],
                        skipped,
                        end: end === null ? null : { row: end },
                        more,
                    };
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
            find: (raw, settings) => [raw.by === "rules" ? byRules(raw, settings) : byModel(raw)],
        },
    });
}
