import { logger } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { maskRequestErrors } from "@genesiscz/utils/telegram-bot/lib/api";
import { Bot, BotError, type CommandContext, type Context } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import { type CallbackRouter, createCallbackRouter, registerCallbackRouter } from "./callbacks";
import { registerHelpCommand } from "./handlers/help";
import { type ItemsPort, registerItemMessages } from "./handlers/items";
import { registerRunCommand } from "./handlers/run";
import { registerStatusCommand } from "./handlers/status";
import { registerTasksCommand } from "./handlers/tasks";
import { registerToolsCommand } from "./handlers/tools";
import { createRateLimiter, type RateLimiter } from "./security";

export interface CreateBotOptions {
    /** Bot API base URL; Telegram's own when omitted. */
    apiRoot?: string;
    /** Skips the `getMe` call that `bot.init()` would make. */
    botInfo?: UserFromGetMe;
    rateLimiter?: RateLimiter;
    /** Routes button presses by their `<prefix>:`; unknown prefixes receive a default answer. */
    callbacks?: CallbackRouter;
    /** Makes a work item of a text without a slash; without it such a text does nothing. */
    items?: ItemsPort;
}

/** Which chats the bot takes updates from, by kind: messages (commands) and button presses. */
export interface BotChats {
    /** The only chat whose messages reach a command handler (`/run` and `/tools` run tools on this Mac). */
    commands: number;
    /** Chats whose button presses reach the callback router: the commands chat and the decisions chat. */
    presses: readonly number[];
}

/** `chats`: one chat for everything, or the commands chat and the press chats (`botChats` in `../lib/config`). */
export function createBot(token: string, chats: number | BotChats, options: CreateBotOptions = {}): Bot {
    const bot = new Bot(token, { botInfo: options.botInfo, client: { apiRoot: options.apiRoot } });
    bot.api.config.use(maskRequestErrors(token));
    const rateLimiter = options.rateLimiter ?? createRateLimiter();
    const byKind = typeof chats === "number" ? { commands: chats, presses: [chats] } : chats;
    const commandChats = new Set([byKind.commands]);
    const pressChats = new Set([byKind.commands, ...byKind.presses]);

    bot.use(async (ctx, next) => {
        const chatId = ctx.chat?.id;
        const allowed = ctx.callbackQuery ? pressChats : commandChats;
        if (chatId === undefined || !allowed.has(chatId)) {
            logger.debug(
                { chatId, updateId: ctx.update.update_id },
                "telegram-bot: dropped an update from a chat that is not allowed"
            );
            return;
        }

        p.log.info(`Incoming: chat=${chatId} text="${ctx.message?.text ?? "(none)"}"`);
        await next();
    });

    bot.use(async (ctx, next) => {
        const text = ctx.message?.text;
        if (!text?.startsWith("/")) {
            await next();
            return;
        }

        const command = text.slice(1).split(/\s+/)[0].toLowerCase().replace(/@\w+$/, "");
        p.log.step(`Command: /${command}`);

        const verdict = rateLimiter.check(command);
        if (!verdict.allowed) {
            const seconds = Math.ceil((verdict.retryAfterMs ?? 0) / 1000);
            p.log.warn(`Rate limited: /${command}, retry in ${seconds}s`);
            await ctx.reply(`Too many requests. Try again in ${seconds}s.`);
            return;
        }

        await next();
    });

    bot.catch((err) => {
        p.log.error(`Bot error: ${err.error instanceof Error ? err.error.message : String(err.error)}`);
    });

    registerStatusCommand(bot);
    registerTasksCommand(bot);
    registerRunCommand(bot);
    registerToolsCommand(bot);
    registerHelpCommand(bot);

    if (options.items) {
        registerItemMessages(bot, options.items, rateLimiter);
    }

    registerCallbackRouter(bot, options.callbacks ?? createCallbackRouter({}));

    return bot;
}

/**
 * The one entry point for an update. Polling reaches it through grammY's own loop, which calls
 * `bot.handleUpdate` for every update it fetches, and the webhook receiver calls this function. Both
 * therefore run the same middleware: the chat allowlist, the rate limit, then the command handlers.
 */
export async function handleUpdate(bot: Bot, update: Update): Promise<void> {
    try {
        await bot.handleUpdate(update);
    } catch (err) {
        if (err instanceof BotError) {
            await bot.errorHandler(err);
            return;
        }

        throw err;
    }
}

export type BotCommandContext = CommandContext<Context>;
