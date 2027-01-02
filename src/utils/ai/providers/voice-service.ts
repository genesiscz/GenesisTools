import { logger } from "@genesiscz/utils/logger";
import { AiConfigStore } from "../config/AiConfigStore";
import type { AccountEntry } from "../config/schema";
import type { LearnedVoice } from "../voices/types";

/** What the services that hold a learned voice do in the same way. */

export const serviceAccounts = async (provider: string): Promise<readonly AccountEntry[]> =>
    (await AiConfigStore.readOnly()).accounts({ provider, enabled: true });

export const noServiceAccount = (title: string): string =>
    `There is no ${title} account in the AI accounts of this Mac.`;

/** The account that a new voice is made with. A named one is taken or nothing is. */
export function learningAccount(accounts: readonly AccountEntry[], title: string, id?: string): AccountEntry {
    const account = id ? accounts.find((entry) => entry.id === id) : accounts[0];

    if (!account) {
        throw new Error(noServiceAccount(title));
    }

    return account;
}

/** The account that holds a voice. No other one is ever taken in its place. */
export function holdingAccount({
    accounts,
    voice,
    title,
}: {
    accounts: readonly AccountEntry[];
    voice: LearnedVoice;
    title: string;
}): AccountEntry {
    const account = accounts.find(({ id }) => id === voice.held?.accountId);

    if (!account) {
        throw new Error(
            `The ${title} account that holds this voice is not on this Mac any more. Delete "${voice.name}" on its site.`
        );
    }

    return account;
}

/** Logs what the site said and gives it back. A person reads our own sentence. */
export async function logRefusal(response: Response, provider: string, what: string): Promise<string> {
    const said = (await response.text().catch(() => "")).slice(0, 500);
    logger.warn({ status: response.status, said }, `[${provider}] ${what}`);
    return said;
}

/** For an upload whose end is not known. */
export function voiceMayBeThere({ what, name, cause }: { what: string; name: string; cause?: unknown }): Error {
    return new Error(`${what} The voice "${name}" may be there already: look on its site before you try again.`, {
        cause,
    });
}
