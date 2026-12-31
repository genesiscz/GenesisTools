/** Mail.app as the mail trigger and the mail integration read it. It loads on the first read only. */
import type { MailDatabase } from "@genesiscz/utils/macos/MailDatabase";
import type { MailAnswer, WaitingAsk, WaitingPage } from "@genesiscz/utils/macos/mail/waiting";
import { readOnce } from "../read";

export interface MailReader {
    /** The address of each account, by the id that Mail gives the account. */
    accounts(): Promise<ReadonlyMap<string, string>>;
    waiting(ask: WaitingAsk): WaitingPage;
    answer(own: readonly string[], messageId: string): MailAnswer;
    close(): void;
}

/** One for the process: a run can check many mails, and each of these objects waits for the end of the process. */
let shared: MailDatabase | undefined;
/** The accounts come from a count over all mails, so the mails of one run share it. */
const accountsOnce = readOnce<ReadonlyMap<string, string>>();

export async function openMail(): Promise<MailReader> {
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
        waiting: (ask) => db.waitingMails(ask),
        answer: (own, messageId) => db.answerTo(own, messageId),
        close: () => db.close(),
    };
}
