import { out } from "@genesiscz/utils/logger";
import bigInt from "big-integer";
import { Api, TelegramClient, utils } from "telegram";
import type { Entity, EntityLike } from "telegram/define";
import { NewMessage, type NewMessageEvent } from "telegram/events";
import { DeletedMessage, type DeletedMessageEvent } from "telegram/events/DeletedMessage";
import { EditedMessage, type EditedMessageEvent } from "telegram/events/EditedMessage";
import { Logger, type LogLevel } from "telegram/extensions/Logger";
import { StringSession } from "telegram/sessions";
import type { Dialog } from "telegram/tl/custom/dialog";
import type { TelegramToolConfig } from "./TelegramToolConfig";
import type { TakeoutHandle } from "./takeout";
import { DEFAULTS } from "./types";

export interface AuthCallbacks {
    phoneNumber: () => Promise<string>;
    phoneCode: () => Promise<string>;
    password: () => Promise<string>;
}

interface StopHandle {
    stop: () => void;
}

const TAKEOUT_PAGE_SIZE = 100;

/**
 * GramJS turns on its per-chunk wait (waitTime 1) for an iterMessages call whose limit is above 3000, and the first
 * wait computes a negative delay, which prints TimeoutNegativeWarning. waitTime: 0 does not help, because GramJS
 * replaces a falsy waitTime with that default. So getMessages iterates in calls of at most 3000 messages.
 */
const ITER_CALL_LIMIT = 3000;

type HistoryPage = Api.messages.Messages | Api.messages.MessagesSlice | Api.messages.ChannelMessages;

/** InvokeWithTakeout is typed as returning unknown; a GetHistory answer is one of these three. */
function isHistoryPage(value: unknown): value is HistoryPage {
    return (
        value instanceof Api.messages.Messages ||
        value instanceof Api.messages.MessagesSlice ||
        value instanceof Api.messages.ChannelMessages
    );
}

interface HistoryPageOptions {
    limit?: number;
    offsetDate?: number;
    minId?: number;
    maxId?: number;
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

    /**
     * Ends the client for good, with the connections that media downloads opened to other data centers. GramJS 2.26 keeps
     * each of those for 30 s on a release timer, and its disconnect does not clear the timers (it reads the Maps with
     * Object.values, which returns nothing for a Map), so a run that downloaded media waited 30 s more before it exited.
     * destroy, not disconnect, also stops the update loop, which otherwise failed with TIMEOUT after the disconnect.
     */
    async disconnect(): Promise<void> {
        const releaseTimers: unknown = Reflect.get(this.client, "_exportedSenderReleaseTimeouts");

        if (releaseTimers instanceof Map) {
            for (const timer of releaseTimers.values()) {
                clearTimeout(timer);
            }

            releaseTimers.clear();
        }

        await Promise.all(
            [...this.client._exportedSenderPromises.keys()].map((dcId) => this.client._cleanupExportedSender(dcId))
        );
        await this.client.destroy();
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
        options: HistoryPageOptions & { takeout?: TakeoutHandle } = {}
    ): AsyncGenerator<Api.Message> {
        if (options.takeout) {
            yield* this.getHistoryWithTakeout(peer, options.takeout, options);
            return;
        }

        let left = options.limit ?? Number.POSITIVE_INFINITY;
        let offsetId: number | undefined;

        while (left > 0) {
            const callLimit = Math.min(left, ITER_CALL_LIMIT);
            let yielded = 0;
            let lastId: number | undefined;

            for await (const message of this.client.iterMessages(peer, {
                limit: callLimit,
                // No offsetId key on the first call: GramJS runs Math.max(offsetId, maxId), and undefined makes it NaN.
                ...(offsetId === undefined ? { offsetDate: options.offsetDate } : { offsetId }),
                minId: options.minId,
                maxId: options.maxId,
            })) {
                yield message;
                yielded++;
                lastId = message.id;
            }

            if (yielded < callLimit || lastId === undefined) {
                return;
            }

            left -= yielded;
            offsetId = lastId;
        }
    }

    /**
     * messages.GetHistory in pages of 100, each wrapped in InvokeWithTakeout. Same order and filters as iterMessages:
     * newest first, older than offsetDate, newer than minId, older than maxId, at most limit.
     * Service and empty messages are skipped.
     */
    private async *getHistoryWithTakeout(
        peer: EntityLike,
        takeout: TakeoutHandle,
        options: HistoryPageOptions
    ): AsyncGenerator<Api.Message> {
        const inputPeer = await this.client.getInputEntity(peer);
        const limit = options.limit ?? Number.POSITIVE_INFINITY;
        let offsetId = 0;
        let offsetDate = options.offsetDate ?? 0;
        let yielded = 0;

        while (yielded < limit) {
            const page = await this.client.invoke(
                new Api.InvokeWithTakeout({
                    takeoutId: takeout.id,
                    query: new Api.messages.GetHistory({
                        peer: inputPeer,
                        offsetId,
                        offsetDate,
                        addOffset: 0,
                        limit: Math.min(TAKEOUT_PAGE_SIZE, limit - yielded),
                        maxId: options.maxId ?? 0,
                        minId: options.minId ?? 0,
                        hash: bigInt(0),
                    }),
                })
            );

            if (!isHistoryPage(page) || page.messages.length === 0) {
                return;
            }

            const entities = new Map<string, Entity>();

            for (const entity of [...page.users, ...page.chats]) {
                entities.set(utils.getPeerId(entity), entity);
            }

            for (const message of page.messages) {
                if (!(message instanceof Api.Message)) {
                    continue;
                }

                message._finishInit(this.client, entities, inputPeer);
                yield message;
                yielded++;

                if (yielded >= limit) {
                    return;
                }
            }

            offsetId = page.messages[page.messages.length - 1].id;
            offsetDate = 0;
        }
    }

    /** The messages with these ids in one GramJS call (it asks Telegram in chunks of 100). A missing id is left out. */
    async getMessagesByIds(peer: EntityLike, ids: number[]): Promise<Api.Message[]> {
        const messages = await this.client.getMessages(peer, { ids });
        return messages.filter((message) => message instanceof Api.Message);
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
