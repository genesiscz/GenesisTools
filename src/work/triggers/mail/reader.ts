/**
 * Mail.app as the mail trigger and the mail integration read it. It loads on the first read only. The index of the files
 * of the mails lives as long as the process; a mail that it does not hold makes it walk again, once for a read.
 */
import type { EmlxBodyExtractor } from "@app/macos/lib/mail/emlx";
import type { MailDatabase } from "@genesiscz/utils/macos/MailDatabase";
import type { IncomingAsk, IncomingPage } from "@genesiscz/utils/macos/mail/incoming";
import type { MailReply, SentAsk, SentPage } from "@genesiscz/utils/macos/mail/sent";
import type { MailAnswer, WaitingAsk, WaitingPage } from "@genesiscz/utils/macos/mail/waiting";
import { refuseHostEffectInTest } from "@genesiscz/utils/test-process";
import { readOnce } from "../read";

export interface MailReader {
    /** The address of each account, by the id that Mail gives the account. */
    accounts(): Promise<ReadonlyMap<string, string>>;
    /** The addresses that his sent mails carry, which the accounts do not all list. */
    sentFrom(): Promise<readonly string[]>;
    waiting(ask: WaitingAsk): WaitingPage;
    incoming(ask: IncomingAsk): IncomingPage;
    sent(ask: SentAsk): SentPage;
    /** The text of each mail that is on this Mac, by its row. */
    texts(rowids: readonly number[]): Promise<ReadonlyMap<number, string>>;
    answer(own: readonly string[], messageId: string): MailAnswer;
    reply(own: readonly string[], messageId: string): MailReply;
    close(): void;
}

/** One for the process: a run can check many mails, and each of these objects waits for the end of the process. */
let shared: MailDatabase | undefined;
/** The accounts come from a count over all mails, so the mails of one run share it. */
const accountsOnce = readOnce<ReadonlyMap<string, string>>();
const sentFromOnce = readOnce<readonly string[]>();

/**
 * Every address of the owner, lower case: the accounts of Mail, what his sent mails carry, and the aliases that the
 * mail settings name.
 */
export async function ownerAddresses(
    mail: Pick<MailReader, "accounts" | "sentFrom">,
    aliases: readonly string[]
): Promise<string[]> {
    const [accounts, sent] = await Promise.all([mail.accounts(), mail.sentFrom()]);
    return [...new Set([...accounts.values(), ...sent, ...aliases.map((address) => address.toLowerCase())])];
}

/** Where the file of each mail is. One walk over Mail's folders takes 0.7 s. */
type Bodies = Pick<EmlxBodyExtractor, "getEmlxPath" | "parseEmlxFile">;

export function textReader(walk: () => Promise<Bodies>): MailReader["texts"] {
    let held: Promise<Bodies> | undefined;

    return async (rowids) => {
        const texts = new Map<number, string>();

        if (rowids.length === 0) {
            return texts;
        }

        // An index that this call built is as new as can be.
        let fresh = held === undefined;
        held ??= walk();
        let bodies = await held;

        for (const rowid of rowids) {
            let path = bodies.getEmlxPath(rowid);

            // Mail can have stored this mail after the walk.
            if (path === null && !fresh) {
                fresh = true;
                held = walk();
                bodies = await held;
                path = bodies.getEmlxPath(rowid);
            }

            const text = path === null ? null : await bodies.parseEmlxFile(path);

            if (text !== null) {
                texts.set(rowid, text);
            }
        }

        return texts;
    };
}

const textsOnThisMac = textReader(async () => (await import("@app/macos/lib/mail/emlx")).EmlxBodyExtractor.create());

export async function openMail(): Promise<MailReader> {
    refuseHostEffectInTest(
        "the owner's own mail",
        "Give the mail trigger and integration an open of your own in tests."
    );
    const db = shared ?? new (await import("@genesiscz/utils/macos/MailDatabase")).MailDatabase();
    shared = db;
    return {
        accounts: () =>
            accountsOnce("accounts", async () => {
                const accounts = await db.listAccounts();
                // An account without a sent mail and without an inbox has no address to show: "unknown".
                return new Map(
                    accounts
                        .filter(({ email }) => email.includes("@"))
                        .map(({ uuid, email }) => [uuid, email.toLowerCase()])
                );
            }),
        sentFrom: () => sentFromOnce("sent", async () => db.sentFrom()),
        waiting: (ask) => db.waitingMails(ask),
        incoming: (ask) => db.incomingMails(ask),
        sent: (ask) => db.sentMails(ask),
        texts: textsOnThisMac,
        answer: (own, messageId) => db.answerTo(own, messageId),
        reply: (own, messageId) => db.replyTo(own, messageId),
        close: () => db.close(),
    };
}
