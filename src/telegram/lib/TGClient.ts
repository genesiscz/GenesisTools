import { out } from "@genesiscz/utils/logger";
import bigInt from "big-integer";
import { Api, TelegramClient } from "telegram";
import type { EntityLike } from "telegram/define";
import { NewMessage, type NewMessageEvent } from "telegram/events";
import { DeletedMessage, type DeletedMessageEvent } from "telegram/events/DeletedMessage";
import { EditedMessage, type EditedMessageEvent } from "telegram/events/EditedMessage";
import { Logger, type LogLevel } from "telegram/extensions/Logger";
import { StringSession } from "telegram/sessions";
import type { Dialog } from "telegram/tl/custom/dialog";
import type { TelegramToolConfig } from "./TelegramToolConfig";
import { DEFAULTS } from "./types";

export interface AuthCallbacks {
    phoneNumber: () => Promise<string>;
    phoneCode: () => Promise<string>;
    password: () => Promise<string>;
}

interface StopHandle {
    stop: () => void;
}

export interface TGClientOptions {
    /** Send GramJS's own log lines to stderr, so stdout carries only the command's result (history commands). */
    gramLogsToStderr?: boolean;
}

/** GramJS's logger writes with console.log (stdout); this one writes the same line to stderr. */
class StderrGramLogger extends Logger {
    override log(level: LogLevel, message: string, color: string): void {
        process.stderr.write(`${color}${this.format(message, level)}\x1b[0m\n`);
    }
}

export class TGClient {
    private client: TelegramClient;

    constructor(apiId: number, apiHash: string, session = "", options: TGClientOptions = {}) {
        this.client = new TelegramClient(new StringSession(session), apiId, apiHash, {
            connectionRetries: DEFAULTS.connectionRetries,
            ...(options.gramLogsToStderr ? { baseLogger: new StderrGramLogger() } : {}),
        });
    }

    static fromConfig(config: TelegramToolConfig, options: TGClientOptions = {}): TGClient {
        return new TGClient(config.getApiId(), config.getApiHash(), config.getSession(), options);
    }

    async startWithAuth(callbacks: AuthCallbacks): Promise<void> {
        await this.client.start({
            phoneNumber: callbacks.phoneNumber,
            phoneCode: callbacks.phoneCode,
            password: callbacks.password,
            onError: (err) => out.error("Auth error:", err),
        });
    }

    async connect(): Promise<boolean> {
        await this.client.connect();
        return this.client.checkAuthorization();
    }

    async disconnect(): Promise<void> {
        await this.client.disconnect();
    }

    getSessionString(): string {
        return (this.client.session as StringSession).save();
    }

    async getMe(): Promise<Api.User> {
        return this.client.getMe() as Promise<Api.User>;
    }

    /** undefined = every dialog, from every folder. */
    async getDialogs(limit?: number): Promise<Dialog[]> {
        return this.client.getDialogs({ limit });
    }

    private static readonly ENTITY_NOT_FOUND = "Could not find the input entity";

    async sendMessage(userId: string, text: string, username?: string): Promise<Api.Message> {
        try {
            return await this.client.sendMessage(userId, { message: text });
        } catch (err) {
            if (username && String(err).includes(TGClient.ENTITY_NOT_FOUND)) {
                return this.client.sendMessage(username, { message: text });
            }

            throw err;
        }
    }

    async sendTyping(userId: string, username?: string): Promise<void> {
        let peer: Api.TypeInputPeer;

        try {
            peer = await this.client.getInputEntity(userId);
        } catch (err) {
            if (username && String(err).includes(TGClient.ENTITY_NOT_FOUND)) {
                peer = await this.client.getInputEntity(username);
            } else {
                throw err;
            }
        }

        await this.client.invoke(
            new Api.messages.SetTyping({
                peer,
                action: new Api.SendMessageTypingAction(),
            })
        );
    }

    startTypingLoop(userId: string, username?: string): StopHandle {
        let stopped = false;

        const tick = async () => {
            if (stopped) {
                return;
            }

            try {
                await this.sendTyping(userId, username);
            } catch {
                // ignore typing errors
            }
        };

        tick();
        const interval = setInterval(tick, DEFAULTS.typingIntervalMs);

        return {
            stop: () => {
                stopped = true;
                clearInterval(interval);
            },
        };
    }

    onNewMessage(handler: (event: NewMessageEvent) => Promise<void>): void {
        this.client.addEventHandler(handler, new NewMessage({}));
    }

    onEditedMessage(handler: (event: EditedMessageEvent) => Promise<void>): void {
        this.client.addEventHandler(handler, new EditedMessage({}));
    }

    onDeletedMessage(handler: (event: DeletedMessageEvent) => Promise<void>): void {
        this.client.addEventHandler(handler, new DeletedMessage({}));
    }

    get raw(): TelegramClient {
        return this.client;
    }

    // ── History methods (Phase 2 preparation) ──────────────────────────

    async *getMessages(
        peer: EntityLike,
        options: { limit?: number; offsetDate?: number; minId?: number; maxId?: number } = {}
    ): AsyncGenerator<Api.Message> {
        for await (const message of this.client.iterMessages(peer, {
            limit: options.limit,
            offsetDate: options.offsetDate,
            minId: options.minId,
            maxId: options.maxId,
        })) {
            yield message;
        }
    }

    async getMessageCount(peer: EntityLike): Promise<number> {
        const result = await this.client.invoke(
            new Api.messages.Search({
                peer: await this.client.getInputEntity(peer),
                q: "",
                filter: new Api.InputMessagesFilterEmpty(),
                minDate: 0,
                maxDate: 0,
                offsetId: 0,
                addOffset: 0,
                limit: 0,
                maxId: 0,
                minId: 0,
                hash: bigInt(0),
            })
        );

        if ("count" in result) {
            return result.count;
        }

        return 0;
    }
}
