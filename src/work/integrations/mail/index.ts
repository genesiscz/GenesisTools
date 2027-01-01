/**
 * Mail.app: the few mails that need the owner. Rules leave out what no reader has to see (`mail/incoming.ts`), and the
 * model that he chose reads the rest: a part of the text, with the facts that tell a mail for him from a mailing. With no
 * model, only one rule makes an item: a mail of a person he knows that waits for his answer. Then no text is opened.
 *
 * With `sent` on, a model also reads the mails that he sent (`mail/sent.ts`), for what he promised and for the answers
 * that he waits for.
 */
import { routerLink } from "@genesiscz/utils/browser-router/router-link";
import { formatLocalDate } from "@genesiscz/utils/date";
import { macosPermissionsCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { MacDatabaseError } from "@genesiscz/utils/macos/MacDatabase";
import { type IncomingMail, mailGist } from "@genesiscz/utils/macos/mail/incoming";
import { forwardWords, type SentMail } from "@genesiscz/utils/macos/mail/sent";
import type { WaitingMail } from "@genesiscz/utils/macos/mail/waiting";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";
import { runningNames } from "@genesiscz/utils/process/processes";
import { clipOneLine } from "@genesiscz/utils/string";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Blocked, Finding, Integration, Outcome, Watch } from "@genesiscz/utils/work/integrations/types";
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
    sent: z
        .boolean()
        .default(false)
        .describe(
            "Also read the mails that you send, to find what you promised and whose answer you wait for. Your reader sees a part of each."
        ),
    /** The day when `sent` was turned on: no mail that you sent before it is read. */
    sentSince: z.iso.date().optional(),
});
type Settings = z.output<typeof settingsSchema>;

const TASK = `Each row is a mail that the owner got. "text" begins with what is known about the sender. Most mails need nothing from him.
mine is true when the owner has to do something because of this mail: answer a person who asks or waits, pay, sign, confirm, send or decide something, renew what ends, repair a thing of his that fails or will stop, or be somewhere on a day.
mine is false for a newsletter, an offer, a survey, an invitation to buy, a receipt, a bill that is paid by itself, a parcel on its way, a sign-in code, a sign-in that he did himself, a notice that only tells, a notice of a tool about work that others do, thanks, and a mail to a group in which somebody else is asked.
mine is false when he already has a task from this sender about the same thing, and the mail only says it again.
A mail that threatens or promises a prize and does not fit its sender's address is a fraud: mine is false.
When in doubt about a person who writes to him alone, mine is true. When in doubt about a mailing or a machine, mine is false.
A row that begins with "[the owner sent this mail" is his own mail, and only these rules hold for it. mine is true in two cases. He promised to do a thing and it is still to do: waits is false and the title says the thing. Or he asked the person to do, send or answer something and now waits for it: waits is true and the title says what he waits for. Else mine is false: thanks, news, an answer that needs nothing back, a polite question. When in doubt, mine is false.`;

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
    | (Place & { by: "model"; mail: IncomingMail; text: string | null })
    /** waitId: the wait of this thread, which can be one that still stands from an earlier mail. */
    | (Place & { by: "sent"; mail: SentMail; text: string | null; waitId: string });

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
    const words = text === null ? NO_TEXT : mailGist(text);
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

const NO_TEXT = "(the text is not on this Mac)";
const person = ({ name, address }: { name: string | null; address: string }) => name ?? address;
const waitKey = (messageId: string) => `wait:${messageId}`;

/**
 * One thread has one open wait: an earlier one that he has not closed takes this mail too. One whose reply is here ends
 * by it, maybe only after this read, so it takes no later question.
 */
const standingWait = (
    { thread, waitId }: SentMail,
    outcomes: ReadonlyMap<string, Outcome>,
    hasReply: (id: string) => boolean
) =>
    thread.find((id) => {
        const outcome = outcomes.get(waitKey(id));
        return (outcome === "waits" || outcome === "open") && !hasReply(id);
    }) ?? waitId;

function bySent({ mail, url, text, waitId }: Raw & { by: "sent" }): Finding<"answer"> {
    const { messageId, subject, sender, to, written } = mail;
    const [first, ...others] = to;
    const who = person(first);
    const facts = [
        "the owner sent this mail",
        `to ${who}${others.length === 0 ? "" : ` and ${times(others.length, "other address")}`}`,
        `he wrote ${times(written, "mail")} to this address`,
    ].join("; ");
    const words = text === null ? NO_TEXT : mail.forward ? forwardWords(text) : mailGist(text);
    return {
        kind: "maybe",
        id: messageId,
        title: subject === "" ? `Mail to ${who}` : subject,
        text: `[${facts}]\nTo: ${first.name === null ? first.address : `${first.name} <${first.address}>`}\n${words}`,
        said: {
            who: { name: person(sender), self: true },
            place: subject === "" ? who : subject,
            quote: null,
            link: url,
            remote: null,
            at: new Date(mail.sentAt * 1000).toISOString(),
        },
        waiting: {
            who,
            id: waitKey(waitId),
            watch: { kind: "answer", target: messageAddress(messageId), on: "replied", effect: "finish" },
        },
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
    app: MailApp = mailApp,
    today: () => Date = () => new Date()
): Integration<"mail"> {
    return defineIntegration({
        id: "mail",
        label: "Mail",
        glyph: "mail",
        privacy: "personal",
        settings: settingsSchema,
        stamp(settings, day) {
            const { sentSince, ...rest } = settings;
            return settings.sent === true ? { ...rest, sentSince: sentSince ?? day } : rest;
        },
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
            async read({ settings, cursor, from, named, model, outcomes, limit }) {
                const { days, me, never, sent, sentSince } = settings;
                let mail: MailReader | undefined;

                try {
                    mail = await open();
                    const accounts = await mail.accounts();
                    const own = await ownerAddresses(mail, me);
                    const after = cursor?.row ?? null;
                    const unwanted = never.map((one) => one.toLowerCase());
                    const namedIds = new Set(
                        [...accounts].filter(([, address]) => named.has(address)).map(([id]) => id)
                    );
                    // A file that was edited by hand has no day: then the position says what was read, and the first read takes today.
                    const firstDay =
                        sentSince === undefined && after !== null
                            ? from
                            : new Date(`${sentSince ?? formatLocalDate(today())}T00:00:00`);
                    const sentOf = (reader: MailReader, until: number | undefined, most: number) =>
                        reader.sent({
                            own,
                            accounts: namedIds,
                            after,
                            ...(until !== undefined ? { until } : {}),
                            since: firstDay > from ? firstDay : from,
                            limit: most,
                        });
                    const thingOf = (id: string, raw: Raw) => ({
                        id,
                        after: { row: raw.mail.rowid },
                        scope: accounts.get(raw.mail.account) ?? null,
                        at: new Date(raw.mail.sentAt * 1000).toISOString(),
                        raw,
                    });
                    const placeOf = ({ account, rowid }: WaitingMail | IncomingMail | SentMail) => ({
                        to: accounts.get(account) ?? account,
                        url: linkTo(rowid),
                    });

                    if (model === "none") {
                        const page = mail.waiting({
                            own,
                            after,
                            from,
                            waitSeconds: days * DAY,
                            never: unwanted,
                            limit,
                        });
                        // Only a model can tell a promise from thanks, so these are counted and none is opened.
                        const mine = sent && page.end !== null ? sentOf(mail, page.end, limit) : null;
                        // The page ends where the first of the two reads had to stop.
                        const end = mine?.more ? mine.end : page.end;
                        const unread = mine?.mails.length ?? 0;
                        return {
                            kind: "page",
                            things: page.mails
                                .filter(({ rowid }) => end !== null && rowid <= end)
                                .map((one) => thingOf(one.waitId, { by: "rules", mail: one, ...placeOf(one) })),
                            unreadable: [],
                            skipped: { ...mine?.skipped, ...(unread > 0 ? { "sent-without-reader": unread } : {}) },
                            end: end === null ? null : { row: end },
                            more: page.more || mine?.more === true,
                        };
                    }

                    const source = mail;
                    const both = (until?: number) => ({
                        got: source.incoming({
                            own,
                            accounts: namedIds,
                            never: unwanted,
                            outcomes,
                            after,
                            ...(until !== undefined ? { until } : {}),
                            since: from,
                            limit,
                        }),
                        mine: sent ? sentOf(source, until, limit) : null,
                    });
                    let { got, mine } = both();
                    let { end, more } = got;

                    if (mine !== null) {
                        const rows = [...got.mails, ...mine.mails].map(({ rowid }) => rowid).sort((a, b) => a - b);
                        // The page ends where the first of the two reads had to stop, and holds `limit` mails at most.
                        const stops = [
                            got.more ? got.end : null,
                            mine.more ? mine.end : null,
                            rows.length > limit ? rows[limit - 1] : null,
                        ].filter((row) => row !== null);

                        if (stops.length > 0) {
                            const stop = Math.min(...stops);
                            ({ got, mine } = both(stop));
                            end = stop;
                            more = true;
                        } else {
                            const ends = [got.end, mine.end].filter((row) => row !== null);
                            end = ends.length === 0 ? null : Math.max(...ends);
                        }
                    }

                    const skipped: Record<string, number> = { ...got.skipped, ...mine?.skipped };
                    const opened = [
                        ...got.mails.filter(({ account }) => namedIds.has(account)),
                        ...(mine?.mails ?? []),
                    ];
                    const texts = model === "reads" ? await source.texts(opened.map(({ rowid }) => rowid)) : new Map();
                    const things = got.mails.map((one) =>
                        thingOf(one.messageId, {
                            by: "model",
                            mail: one,
                            text: texts.get(one.rowid) ?? null,
                            ...placeOf(one),
                        })
                    );

                    const hasReply = (id: string) => source.reply(own, id).state === "replied";

                    for (const one of mine?.mails ?? []) {
                        const text = texts.get(one.rowid) ?? null;

                        if (one.forward && text !== null && forwardWords(text) === "") {
                            skipped["sent-forward-bare"] = (skipped["sent-forward-bare"] ?? 0) + 1;
                            continue;
                        }

                        const waitId = standingWait(one, outcomes, hasReply);
                        things.push(thingOf(one.messageId, { by: "sent", mail: one, text, waitId, ...placeOf(one) }));
                    }

                    return {
                        kind: "page",
                        things: things.sort((a, b) => a.after.row - b.after.row),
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
            find: (raw, settings) => [
                raw.by === "rules" ? byRules(raw, settings) : raw.by === "sent" ? bySent(raw) : byModel(raw),
            ],
        },
    });
}
