/** The mail trigger kind: the owner answered a mail, or somebody answered a mail of his, read from Mail.app on this Mac. */
import { formatLocalDate } from "@genesiscz/utils/date";
import { logger } from "@genesiscz/utils/logger";
import { configOf, integrationsDocument } from "@genesiscz/utils/work/integrations/settings";
import type { TriggerKind } from "@genesiscz/utils/work/triggers/types";
import { z } from "zod";
import { type MailReader, openMail, ownerAddresses } from "./reader";

const log = logger.child({ component: "work:mail" });

/** Addresses of his that no account of Mail has (an alias): a mail from them is his. */
export const aliasesSchema = z.array(z.email()).max(20).default([]);

/** The aliases of the mail settings. A file that does not read leaves the accounts alone, so a mail stays waiting. */
function configuredAliases(): string[] {
    try {
        const { config } = configOf(integrationsDocument().read(), "mail");
        return aliasesSchema.safeParse(config?.settings.me).data ?? [];
    } catch (error) {
        log.warn({ error }, "the aliases of the mail settings could not be read");
        return [];
    }
}

const URL_SHAPE = /^message:(?:\/\/)?(?:%3C|<)(.+?)(?:%3E|>)$/i;

/** The bare Message-ID of a `message:` address, the form in which Mail gives a link to a mail; null for anything else. */
export function messageIdOf(input: string): string | null {
    const found = URL_SHAPE.exec(input.trim())?.[1];

    if (found === undefined) {
        return null;
    }

    try {
        return decodeURIComponent(found);
    } catch {
        return null;
    }
}

export function messageAddress(messageId: string): string {
    const bare = messageId.replace(/^<|>$/g, "");
    return `message://%3C${encodeURIComponent(bare).replace(/%40/g, "@")}%3E`;
}

export function mailKind(
    open: () => Promise<MailReader> = openMail,
    aliases: () => readonly string[] = configuredAliases
): TriggerKind {
    return {
        id: "mail",
        label: "Mail",
        events: [
            { id: "answered", label: "is answered by you" },
            { id: "replied", label: "gets a reply" },
        ],
        network: false,
        accepts: (input) => messageIdOf(input) !== null,
        async normalize(input) {
            const id = messageIdOf(input);
            return id === null
                ? { ok: false, error: `${input} is not a mail: give the message:// address that Mail copies.` }
                : { ok: true, target: messageAddress(id), label: "mail" };
        },
        async observe(def) {
            const id = messageIdOf(def.target);

            if (id === null) {
                return { ok: false, error: `${def.target} is not the address of a mail`, retryable: false };
            }

            const mail = await open();

            try {
                const own = await ownerAddresses(mail, aliases());
                const seen = def.on === "replied" ? mail.reply(own, id) : mail.answer(own, id);

                if (seen.state !== "answered" && seen.state !== "replied") {
                    return { ok: true, snapshot: seen.state, fired: null };
                }

                const when = seen.at === null ? "" : ` on ${formatLocalDate(new Date(seen.at * 1000))}`;
                const what = seen.state === "replied" ? "a reply to your mail came" : "you answered the mail";
                return { ok: true, snapshot: seen.state, fired: { event: def.on, text: `${what}${when}` } };
            } finally {
                mail.close();
            }
        },
    };
}
