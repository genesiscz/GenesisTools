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

/** iterMessages parameters for one call of getMessages, with no key whose value is undefined. */
interface IterCallParams {
    limit: number;
    offsetDate?: number;
    offsetId?: number;
    minId?: number;
    maxId?: number;
}

/**
 * GramJS copies every key of the options over its defaults (Object.assign), so a key set to undefined replaces the
 * default 0, and its Math.max(offsetId, maxId) then gives NaN. So a key goes in only with a value. maxId goes only into
 * the first call: a later call starts below the last id already, and Math.max with maxId would restart at maxId.
 */
function iterCallParams(options: HistoryPageOptions, limit: number, offsetId: number | undefined): IterCallParams {
    const params: IterCallParams = { limit };

    if (offsetId !== undefined) {
        params.offsetId = offsetId;
    } else {
        if (options.offsetDate !== undefined) {
            params.offsetDate = options.offsetDate;
        }

        if (options.maxId !== undefined) {
            params.maxId = options.maxId;
        }
    }

    if (options.minId !== undefined) {
        params.minId = options.minId;
    }

    return params;
}

/** False when no message of the range can pass the minId and maxId filters, so the range needs no request. */
function rangeCanHold(range: Api.MessageRange, options: HistoryPageOptions): boolean {
    if (options.maxId !== undefined && options.maxId > 0 && range.minId >= options.maxId) {
        return false;
    }

    return !(options.minId !== undefined && options.minId > 0 && range.maxId <= options.minId);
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

        const cleanups = await Promise.allSettled(
            [...this.client._exportedSenderPromises.keys()].map((dcId) => this.client._cleanupExportedSender(dcId))
        );
        await this.client.destroy();
        const failed = cleanups.find((result) => result.status === "rejected");

        if (failed) {
            throw failed.reason;
        }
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

    /** peer: a user's id, or the typed input peer of a group or a channel (a bare id would name a user). */
    async sendMessage(peer: EntityLike, text: string, username?: string): Promise<Api.Message> {
        try {
            return await this.client.sendMessage(peer, { message: text });
        } catch (err) {
            if (username && String(err).includes(TGClient.ENTITY_NOT_FOUND)) {
                return this.client.sendMessage(username, { message: text });
            }

            throw err;
        }
    }

    async sendTyping(target: EntityLike, username?: string): Promise<void> {
        let peer: Api.TypeInputPeer;

        try {
            peer = await this.client.getInputEntity(target);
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

    startTypingLoop(target: EntityLike, username?: string): StopHandle {
        let stopped = false;

        const tick = async () => {
            if (stopped) {
                return;
            }

            try {
                await this.sendTyping(target, username);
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

            for await (const message of this.client.iterMessages(peer, iterCallParams(options, callLimit, offsetId))) {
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
     * messages.GetHistory in pages of 100 through a takeout. Telegram asks a takeout to read history per message range
     * (core.telegram.org/api/takeout): the ranges come from messages.getSplitRanges, and each page is wrapped in
     * InvokeWithMessagesRange, then in InvokeWithTakeout. The ranges are read newest first, each until it returns an
     * empty page, so the stream ends only after every range. Same order and filters as iterMessages: newest first, older
     * than offsetDate, newer than minId, older than maxId, at most limit. Service and empty messages are skipped.
     */
    private async *getHistoryWithTakeout(
        peer: EntityLike,
        takeout: TakeoutHandle,
        options: HistoryPageOptions
    ): AsyncGenerator<Api.Message> {
        const inputPeer = await this.client.getInputEntity(peer);
        const ranges = await this.getTakeoutRanges(takeout);
        const limit = options.limit ?? Number.POSITIVE_INFINITY;
        let yielded = 0;

        // Without ranges from Telegram the history is read unscoped, as one range.
        for (const range of ranges.length > 0 ? ranges : [null]) {
            if (range && !rangeCanHold(range, options)) {
                continue;
            }

            let offsetId = 0;
            let offsetDate = options.offsetDate ?? 0;

            while (yielded < limit) {
                const getHistory = new Api.messages.GetHistory({
                    peer: inputPeer,
                    offsetId,
                    offsetDate,
                    addOffset: 0,
                    limit: Math.min(TAKEOUT_PAGE_SIZE, limit - yielded),
                    maxId: options.maxId ?? 0,
                    minId: options.minId ?? 0,
                    hash: bigInt(0),
                });
                const page = await this.client.invoke(
                    new Api.InvokeWithTakeout({
                        takeoutId: takeout.id,
                        query: range ? new Api.InvokeWithMessagesRange({ range, query: getHistory }) : getHistory,
                    })
                );

                if (!isHistoryPage(page) || page.messages.length === 0) {
                    break;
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
    }

    /** The message ranges of messages.getSplitRanges, newest range first. */
    private async getTakeoutRanges(takeout: TakeoutHandle): Promise<Api.MessageRange[]> {
        const answer: unknown = await this.client.invoke(
            new Api.InvokeWithTakeout({ takeoutId: takeout.id, query: new Api.messages.GetSplitRanges() })
        );

        if (!Array.isArray(answer)) {
            return [];
        }

        return answer
            .filter((range): range is Api.MessageRange => range instanceof Api.MessageRange)
            .sort((a, b) => b.maxId - a.maxId);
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
