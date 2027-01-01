/**
 * A text in the commands chat becomes a work item of the owner. The first line is the title and the rest is the body.
 * "#web Fix the login" names the project; every other text goes to the project of the setting.
 */
import * as p from "@genesiscz/utils/prompts/p";
import type { Bot, Context } from "grammy";
import type { RateLimiter } from "../security";

const TITLE_MAX = 120;

export interface NewItem {
    title: string;
    body?: string;
    project: string;
    /** One message makes one item, also when Telegram delivers it twice. */
    request: string;
}

export interface ItemsPort {
    /** The project of a text that names none; null while the feature is off. Read per message, so a change needs no restart. */
    project(): Promise<string | null>;
    projects(): Promise<readonly string[]>;
    add(item: NewItem): Promise<{ ref: string } | { error: string }>;
}

/** The title and the body of a text. A long first line is cut at a word, and then the body holds the whole text. */
export function itemOf(text: string): { title: string; body?: string } {
    const whole = text.trim();
    const [first = "", ...rest] = whole.split("\n");
    const line = first.trim();

    if (line.length <= TITLE_MAX) {
        const body = rest.join("\n").trim();
        return body === "" ? { title: line } : { title: line, body };
    }

    const cut = line.slice(0, TITLE_MAX);
    const space = cut.lastIndexOf(" ");
    return { title: `${cut.slice(0, space > TITLE_MAX / 2 ? space : TITLE_MAX).trimEnd()}…`, body: whole };
}

const PROJECT = /^#([\p{L}\p{N}._-]+)\s+(?=\S)/u;

/** Somebody else's words, forwarded: no task of the owner until he writes it himself. */
function forwardedFromSomebody({ message }: Context): boolean {
    const origin = message?.forward_origin;
    return origin !== undefined && !(origin.type === "user" && origin.sender_user.id === message?.from?.id);
}

export function registerItemMessages(bot: Bot, port: ItemsPort, limiter: RateLimiter): void {
    // Only the private chat with the bot: in a group, another member's text would be written as the owner's.
    const own = bot.filter((ctx) => ctx.chat?.type === "private");

    own.on("message:text", async (ctx) => {
        const text = ctx.message.text;
        const fallback = text.startsWith("/") ? null : await port.project();

        if (fallback === null) {
            return;
        }

        const verdict = limiter.check("item");

        if (!verdict.allowed) {
            const seconds = Math.ceil((verdict.retryAfterMs ?? 0) / 1000);
            await ctx.reply(`Not saved: too many messages. Send it again in ${seconds}s.`);
            return;
        }

        if (forwardedFromSomebody(ctx)) {
            await ctx.reply("Not saved: a forward holds somebody else's words. Write the task in your own words.");
            return;
        }

        const named = PROJECT.exec(text);
        let project: string | undefined = fallback;

        if (named !== null) {
            let known: readonly string[];

            try {
                known = await port.projects();
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                p.log.warn(`Item not saved: ${reason}`);
                await ctx.reply(`Not saved: ${reason}`);
                return;
            }

            project = known.find((name) => name.toLowerCase() === named[1].toLowerCase());
        }

        if (project === undefined) {
            await ctx.reply(`Not saved: there is no project "${named?.[1]}". Without the # it goes to ${fallback}.`);
            return;
        }

        const item = itemOf(named === null ? text : text.slice(named[0].length));
        const request = `telegram:${ctx.chat.id}:${ctx.message.message_id}`;
        const added = await port.add({ ...item, project, request }).catch((error: unknown) => ({
            error: error instanceof Error ? error.message : String(error),
        }));

        if ("error" in added) {
            p.log.warn(`Item not saved: ${added.error}`);
            await ctx.reply(`Not saved: ${added.error}`);
            return;
        }

        p.log.success(`Item ${added.ref} added to ${project}`);
        await ctx.reply(`Added to ${project}: ${item.title}\n${added.ref}`);
    });

    own.on(["message:voice", "message:audio", "message:photo", "message:video", "message:document"], async (ctx) => {
        if ((await port.project()) !== null) {
            await ctx.reply("Not saved: only a text becomes a work item.");
        }
    });
}
