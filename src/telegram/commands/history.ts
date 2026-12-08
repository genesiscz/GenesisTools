import { join, resolve } from "node:path";
import { isInteractive } from "@genesiscz/utils/cli/is-interactive";
import { parsePositiveInt } from "@genesiscz/utils/cli/parse";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { parseDate } from "@genesiscz/utils/date";
import { formatBytes, formatNumber } from "@genesiscz/utils/format";
import { logger, out } from "@genesiscz/utils/logger";
import { detectLanguage, embedText } from "@genesiscz/utils/macos/nlp";
import * as p from "@genesiscz/utils/prompts/p";
import { formatTable } from "@genesiscz/utils/table";
import { type Command, InvalidArgumentError } from "commander";
import pc from "picocolors";
import { AttachmentDownloader } from "../lib/AttachmentDownloader";
import {
    ATTACHMENT_KINDS,
    ATTACHMENT_PAGE,
    type AttachmentFilter,
    fetchAttachmentPages,
    parseAttachmentKinds,
} from "../lib/bulk-attachments";
import { exportAllChats, streamChatExport } from "../lib/bulk-export";
import { parseDate as parseDateNatural } from "../lib/DateParser";
import {
    ALL_DIALOG_KINDS,
    addDistinctTargets,
    type ChatTarget,
    contactNeedsDialogList,
    type DialogKind,
    listChatTargets,
    matchChatTarget,
    parseDialogKinds,
    resolveChatTargets,
    targetFromContact,
    typedPeerOfContact,
} from "../lib/dialogs";
import { downloadChat, embedMessages, syncChatWithReport } from "../lib/download";
import { type ExportFormat, VALID_EXPORT_FORMATS } from "../lib/export";
import { bareIdOfChatKey } from "../lib/peers";
import { displayResults } from "../lib/search";
import { writeStaged } from "../lib/staged-file";
import { TelegramHistoryStore } from "../lib/TelegramHistoryStore";
import { TelegramToolConfig } from "../lib/TelegramToolConfig";
import type { TGClient } from "../lib/TGClient";
import { finishTakeout, startTakeout, TakeoutDelayError, type TakeoutHandle } from "../lib/takeout";
import type { ContactConfig, SearchResult } from "../lib/types";
import { EMBEDDING_LANGUAGES } from "../lib/types";
import { registerChatsCommand } from "./history-chats";
import { connectOrFail, fail } from "./history-shared";

// ── Helpers ───────────────────────────────────────────────────────────

function collectValues(value: string, previous: string[]): string[] {
    return [...previous, value];
}

function parseAttachmentIndex(raw: string): number {
    if (!/^\d+$/.test(raw.trim())) {
        throw new InvalidArgumentError(`--attachment-index must be a whole number, 0 or more (got "${raw}")`);
    }

    return Number.parseInt(raw.trim(), 10);
}

/** --embed or --no-embed decide; with neither, ask in a terminal and skip without one. */
async function shouldEmbedNow({
    flag,
    targets,
    watched,
}: {
    flag: boolean | undefined;
    targets: ChatTarget[];
    watched: ContactConfig[];
}): Promise<boolean> {
    if (flag !== undefined) {
        return flag;
    }

    if (!isInteractive()) {
        const watchedIds = new Set(watched.map((contact) => contact.userId));
        const allWatched = targets.every((target) => watchedIds.has(target.peerId));
        const next = !allWatched
            ? "run the same download again with --embed"
            : toolCommand(
                  `telegram history embed ${targets.length === 1 ? embedSelector(targets[0].chatId) : "--all"}`
              );
        p.log.info(`Embeddings skipped: no terminal to ask in and no --embed. To make them: ${next}`);
        return false;
    }

    const answer = await p.confirm({
        message: "Generate semantic embeddings for new messages?",
        initialValue: true,
        cancel: "back",
    });

    return !p.isCancel(answer) && answer === true;
}

/** The chats rows as match targets: the marked id, the bare id the peers table gives it, the title and @username. */
function storedChatTargets(
    store: TelegramHistoryStore
): Array<{ chatId: string; peerId?: string; title: string; username: string | null }> {
    return store.listChats().map((row) => ({
        chatId: row.chat_id,
        peerId: bareIdOfChatKey(store, row.chat_id, row.chat_type),
        title: row.title,
        username: row.username,
    }));
}

/** The embed argument of one chat: a marked id names it alone; "--" keeps commander from reading -<id> as an option. */
function embedSelector(chatId: string): string {
    return chatId.startsWith("-") ? `-- ${chatId}` : chatId;
}

/**
 * The one watched contact a query names: its bare id, its exact marked id (from the history database, so a basic
 * group's -<id> never matches its channel form), its name or @username. Several matches are refused: it prints them
 * and returns null. undefined when none matches.
 */
function resolveContact(contacts: ContactConfig[], nameOrId: string): ContactConfig | null | undefined {
    const lower = nameOrId.toLowerCase();
    const handle = lower.replace(/^@/, "");
    let store: TelegramHistoryStore | null = null;
    const markedIdOf = (contact: ContactConfig): string => {
        if (!store) {
            store = new TelegramHistoryStore();
            store.open();
        }

        return store.chatIdOfContact(contact);
    };

    try {
        // A marked id names one chat: a watched user whose id is the query wins over a group or a channel with the same
        // bare id (they have their own marked ids).
        const byMarkedId = /^-?\d+$/.test(nameOrId) ? contacts.filter((c) => markedIdOf(c) === nameOrId) : [];

        if (byMarkedId.length === 1) {
            return byMarkedId[0];
        }

        const matches = contacts.filter(
            (c) =>
                c.userId === nameOrId ||
                c.displayName.toLowerCase() === lower ||
                c.username?.toLowerCase() === handle ||
                (nameOrId.startsWith("-") && markedIdOf(c) === nameOrId)
        );

        if (matches.length > 1) {
            fail(
                `"${nameOrId}" matches ${matches.length} watched chats; give the marked id:\n${matches.map((c) => `  ${markedIdOf(c)}  ${c.displayName}`).join("\n")}`
            );
            return null;
        }

        return matches.at(0);
    } finally {
        (store as TelegramHistoryStore | null)?.close();
    }
}

/**
 * A bare --chat id that a watched contact has and that history.db also knows for another chat (a user and a channel
 * that share it) names two chats; the stored-peer path would pick one silently. Prints both marked ids and returns
 * false then.
 */
function refuseBareIdsOfWatchedChats(
    store: TelegramHistoryStore,
    contacts: ContactConfig[],
    queries: string[]
): boolean {
    for (const query of queries.map((each) => each.trim()).filter((each) => /^\d+$/.test(each))) {
        // A watched group whose form local rows do not settle yet (known false) has only a guessed marked id: it is
        // never taken as the same chat as a stored row with that id, which may be a channel.
        const resolved = contacts
            .filter((contact) => contact.userId === query)
            .map((contact) => ({ contact, ...store.resolveContactChatId(contact) }));
        const watched = resolved.map(({ contact, chatId, known }) =>
            known
                ? chatId
                : `${"chatType" in contact ? contact.chatType : "user"} ${contact.userId} (form not known yet)`
        );
        const others = store
            .getPeersById(query)
            .map((row) => row.peer_key)
            .filter((key) => !watched.includes(key));
        const all = [...new Set([...watched, ...others])];

        if (watched.length > 0 && all.length > 1) {
            fail(`--chat ${query} names ${all.length} chats; give the marked id with --chat=<id>: ${all.join(", ")}`);
            return false;
        }
    }

    return true;
}

/**
 * Resolves --chat queries and --dialogs kinds: a numeric id with a stored peer directly, the rest from the full dialog
 * list. Returns null after printing the error when a query matches no chat or more than one.
 */
async function resolveDialogTargets(
    client: TGClient,
    store: TelegramHistoryStore,
    queries: string[],
    kinds: Set<DialogKind> | undefined
): Promise<{ targets: ChatTarget[]; listed: boolean } | null> {
    const { targets, failure, listed } = await resolveChatTargets(client, store, queries, kinds);

    if (!failure) {
        return { targets, listed };
    }

    if (failure.matches.length === 0) {
        fail(`No chat matches "${failure.query}". List them with: ${toolCommand("telegram history chats")}`);
        return null;
    }

    const lines = failure.matches.map(
        (match) => `  ${match.chatId}  ${match.kind}  ${match.title}${match.username ? ` @${match.username}` : ""}`
    );
    fail(`"${failure.query}" matches ${failure.matches.length} chats. Give its id with --chat:\n${lines.join("\n")}`);
    return null;
}

/** Starts a takeout for the kinds of these chats. On TAKEOUT_INIT_DELAY it prints the wait and returns null (exit 1). */
async function startTakeoutOrFail(client: TGClient, targets: ChatTarget[]): Promise<TakeoutHandle | null> {
    try {
        return await startTakeout(client, new Set(targets.map((target) => target.kind)));
    } catch (err) {
        if (err instanceof TakeoutDelayError) {
            const hours = (err.waitSeconds / 3600).toFixed(1);
            fail(
                `Telegram refused the takeout for now: wait about ${hours} h (${err.waitSeconds} s). ` +
                    "Telegram allows a takeout only from a login that is old enough, and it may ask you to confirm " +
                    "the data-export request in another Telegram app. Run without --takeout meanwhile."
            );
            return null;
        }

        throw err;
    }
}

// ── Download Command ──────────────────────────────────────────────────

function registerDownloadCommand(history: Command): void {
    history
        .command("download [contact]")
        .description("Download conversation history to local SQLite database")
        .option("--since <date>", "Start date (YYYY-MM-DD)")
        .option("--until <date>", "End date (YYYY-MM-DD)")
        .option("--limit <n>", "Max messages to download", parsePositiveInt("--limit"))
        .option("--all", "Download all configured contacts")
        .option(
            "--chat <query>",
            "Any chat from the full dialog list: id, @username or title (repeatable)",
            collectValues,
            []
        )
        .option(
            "--dialogs <kinds>",
            `Every chat of these kinds: all, or a comma list of ${ALL_DIALOG_KINDS.join(", ")}`
        )
        .option("--embed", "Make semantic embeddings after the download, without asking")
        .option("--no-embed", "Skip the embeddings, without asking")
        .option("--full", "The whole history, since the first message (not together with --since)")
        .option("--takeout", "Use a Telegram takeout session (opt-in; Telegram shows a data-export request)")
        .action(
            async (
                contactName: string | undefined,
                opts: {
                    since?: string;
                    until?: string;
                    limit?: number;
                    all?: boolean;
                    embed?: boolean;
                    chat: string[];
                    dialogs?: string;
                    full?: boolean;
                    takeout?: boolean;
                },
                command: Command
            ) => {
                p.intro(pc.bgMagenta(pc.white(" telegram history download ")));

                const config = new TelegramToolConfig();
                const data = await config.load();

                if (!data) {
                    fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                    return;
                }

                if (opts.full && opts.since) {
                    fail("--full and --since do not go together: --full already means since the first message.");
                    return;
                }

                let dialogKinds: Set<DialogKind> | undefined;

                try {
                    dialogKinds = opts.dialogs === undefined ? undefined : parseDialogKinds(opts.dialogs);
                } catch (err) {
                    fail(err instanceof Error ? err.message : String(err));
                    return;
                }

                const wantsDialogList = opts.chat.length > 0 || dialogKinds !== undefined;
                const contacts = data.contacts;

                if (contacts.length === 0 && !wantsDialogList) {
                    fail(
                        `No contacts configured. Run: ${toolCommand("telegram configure")}, or pick chats with --chat or --dialogs.`
                    );
                    return;
                }

                let targetContacts: ContactConfig[];

                if (opts.all) {
                    targetContacts = contacts;
                } else if (contactName) {
                    const found = resolveContact(contacts, contactName);

                    if (found === null) {
                        return;
                    }

                    if (!found) {
                        fail(
                            `Contact "${contactName}" not found. Available: ${contacts.map((c) => c.displayName).join(", ")}`
                        );
                        return;
                    }

                    targetContacts = [found];
                } else if (wantsDialogList) {
                    targetContacts = [];
                } else if (!isInteractive()) {
                    fail("Give a contact, --all, --chat or --dialogs: there is no terminal to ask in.");
                    command.outputHelp({ error: true });
                    return;
                } else {
                    const selected = await p.select({
                        message: "Which contact to download?",
                        options: [
                            ...contacts.map((c) => ({
                                value: c.userId,
                                label: c.displayName,
                                hint: c.username ? `@${c.username}` : undefined,
                            })),
                            { value: "__all__", label: "All contacts" },
                        ],
                        cancel: "back",
                    });

                    if (p.isCancel(selected)) {
                        return;
                    }

                    if (selected === "__all__") {
                        targetContacts = contacts;
                    } else {
                        const found = contacts.find((c) => c.userId === selected);

                        if (!found) {
                            return;
                        }

                        targetContacts = [found];
                    }
                }

                const since = opts.full ? new Date(0) : opts.since ? parseDate(opts.since) : undefined;
                const until = opts.until ? parseDate(opts.until) : undefined;
                const spinner = p.spinner();
                spinner.start("Connecting to Telegram...");

                const client = await connectOrFail(config).catch((err: unknown) => {
                    spinner.stop("Connection failed");
                    throw err;
                });

                if (!client) {
                    spinner.stop("Connection failed");
                    return;
                }

                spinner.stop("Connected");

                const store = new TelegramHistoryStore();
                let takeout: TakeoutHandle | null = null;
                let takeoutSucceeded = false;

                try {
                    store.open();

                    if (!refuseBareIdsOfWatchedChats(store, contacts, opts.chat)) {
                        return;
                    }

                    // The dialog list goes first: it stores each chat's peer, so a watched group then resolves to its
                    // own marked id and typed peer instead of a guess.
                    const fromDialogs = wantsDialogList
                        ? await resolveDialogTargets(client, store, opts.chat, dialogKinds)
                        : { targets: [], listed: false };

                    if (!fromDialogs) {
                        return;
                    }

                    if (
                        !fromDialogs.listed &&
                        targetContacts.some((contact) => contactNeedsDialogList(contact, store))
                    ) {
                        await listChatTargets(client, new Set(ALL_DIALOG_KINDS), store);
                    }

                    const targets: ChatTarget[] = [];
                    let unresolved = false;

                    for (const contact of targetContacts) {
                        const target = targetFromContact(contact, store);

                        if (target) {
                            targets.push(target);
                            continue;
                        }

                        unresolved = true;
                        p.log.error(
                            `${contact.displayName}: not downloaded. The dialog list has no ${"chatType" in contact ? contact.chatType : "user"} with id ${contact.userId}, so there is no typed peer to ask Telegram with; check it with ${toolCommand("telegram history chats")}.`
                        );
                    }

                    addDistinctTargets(targets, fromDialogs.targets);

                    if (opts.takeout && targets.length > 0) {
                        takeout = await startTakeoutOrFail(client, targets);

                        if (!takeout) {
                            return;
                        }
                    }

                    let failed = unresolved;

                    for (const target of targets) {
                        const ok = await downloadChat(client, store, target, {
                            since,
                            until,
                            limit: opts.limit,
                            takeout: takeout ?? undefined,
                        });

                        if (!ok) {
                            failed = true;
                            process.exitCode = 1;
                        }
                    }

                    if (unresolved) {
                        // A requested chat that could not be resolved is a failed run, even when every other chat downloaded.
                        process.exitCode = 1;
                    }

                    takeoutSucceeded = !failed;

                    if (await shouldEmbedNow({ flag: opts.embed, targets, watched: contacts })) {
                        for (const target of targets) {
                            const embedSpinner = p.spinner();
                            embedSpinner.start(`Embedding ${target.title}...`);

                            const { embedded, skipped, unsupportedLangs } = await embedMessages(store, target.chatId);

                            embedSpinner.stop(`${pc.green(String(embedded))} embeddings generated, ${skipped} skipped`);

                            if (unsupportedLangs.size > 0) {
                                const langs = [...unsupportedLangs].join(", ");
                                p.log.warn(
                                    `Some messages were in unsupported languages (${langs}). ` +
                                        `Semantic search only works for: ${[...EMBEDDING_LANGUAGES].join(", ")}. ` +
                                        `Keyword search still works for all languages.`
                                );
                            }
                        }
                    }
                } finally {
                    if (takeout) {
                        await finishTakeout(client, takeout, takeoutSucceeded).catch((err: unknown) => {
                            logger.warn(`Could not finish the takeout session: ${String(err)}`);
                        });
                    }

                    store.close();
                    await client.disconnect();
                }

                p.outro(process.exitCode === 1 ? "Download finished with errors." : "Download complete.");
            }
        );
}

// ── Embed Command ─────────────────────────────────────────────────────

function registerEmbedCommand(history: Command): void {
    history
        .command("embed [contact]")
        .description("Generate semantic embeddings for downloaded messages")
        .option("--all", "Embed all contacts")
        .action(async (contactName: string | undefined, opts: { all?: boolean }, command: Command) => {
            p.intro(pc.bgMagenta(pc.white(" telegram history embed ")));

            const config = new TelegramToolConfig();
            const data = await config.load();

            if (!data) {
                fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                return;
            }

            const contacts = data.contacts;

            if (contacts.length === 0) {
                fail("No contacts configured.");
                return;
            }

            let targetContacts: ContactConfig[];

            if (opts.all) {
                targetContacts = contacts;
            } else if (contactName) {
                const found = resolveContact(contacts, contactName);

                if (found === null) {
                    return;
                }

                if (!found) {
                    fail(
                        `Contact "${contactName}" not found. Available: ${contacts.map((c) => c.displayName).join(", ")}`
                    );
                    return;
                }

                targetContacts = [found];
            } else if (!isInteractive()) {
                fail("Give a contact or --all: there is no terminal to ask in.");
                command.outputHelp({ error: true });
                return;
            } else {
                const selected = await p.select({
                    message: "Which contact to embed?",
                    options: [
                        ...contacts.map((c) => ({
                            value: c.userId,
                            label: c.displayName,
                        })),
                        { value: "__all__", label: "All contacts" },
                    ],
                    cancel: "back",
                });

                if (p.isCancel(selected)) {
                    return;
                }

                if (selected === "__all__") {
                    targetContacts = contacts;
                } else {
                    const found = contacts.find((c) => c.userId === selected);

                    if (!found) {
                        return;
                    }

                    targetContacts = [found];
                }
            }

            const store = new TelegramHistoryStore();
            store.open();

            try {
                for (const contact of targetContacts) {
                    p.log.step(pc.bold(contact.displayName));

                    const spinner = p.spinner();
                    spinner.start("Generating embeddings...");

                    const { embedded, skipped, unsupportedLangs } = await embedMessages(
                        store,
                        store.chatIdOfContact(contact)
                    );

                    const total = store.getEmbeddedCount(store.chatIdOfContact(contact));

                    spinner.stop(
                        `${pc.green(String(embedded))} new embeddings, ${skipped} skipped (${formatNumber(total)} total embedded)`
                    );

                    if (unsupportedLangs.size > 0) {
                        const langs = [...unsupportedLangs].join(", ");
                        p.log.warn(
                            `Some messages were in unsupported languages (${langs}). ` +
                                `Semantic search only works for: ${[...EMBEDDING_LANGUAGES].join(", ")}. ` +
                                `Keyword search still works for all languages.`
                        );
                    }
                }
            } finally {
                store.close();
            }

            p.outro("Embedding complete.");
        });
}

// ── Search Command ────────────────────────────────────────────────────

function registerSearchCommand(history: Command): void {
    history
        .command("search <contact> <query>")
        .description("Search conversation history (keyword, semantic, or hybrid)")
        .option("--since <date>", "Start date (YYYY-MM-DD)")
        .option("--until <date>", "End date (YYYY-MM-DD)")
        .option("--semantic", "Use semantic (vector) search instead of keyword")
        .option("--hybrid", "Use hybrid search (keyword + semantic combined)")
        .option("--limit <n>", "Max results (default: 20)", parsePositiveInt("--limit"))
        .action(
            async (
                contactName: string,
                query: string,
                opts: {
                    since?: string;
                    until?: string;
                    semantic?: boolean;
                    hybrid?: boolean;
                    limit?: number;
                }
            ) => {
                p.intro(pc.bgMagenta(pc.white(" telegram history search ")));

                const config = new TelegramToolConfig();
                const data = await config.load();

                if (!data) {
                    fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                    return;
                }

                const contact = resolveContact(data.contacts, contactName);

                if (contact === null) {
                    return;
                }

                if (!contact) {
                    fail(
                        `Contact "${contactName}" not found. Available: ${data.contacts.map((c) => c.displayName).join(", ")}`
                    );
                    return;
                }

                const store = new TelegramHistoryStore();
                store.open();

                const searchOpts = {
                    since: opts.since ? parseDate(opts.since) : undefined,
                    until: opts.until ? parseDate(opts.until) : undefined,
                    limit: opts.limit ?? 20,
                };

                let results: SearchResult[];

                try {
                    if (opts.semantic || opts.hybrid) {
                        const spinner = p.spinner();
                        spinner.start("Generating query embedding...");

                        let queryEmbedding: Float32Array;

                        try {
                            const langResult = await detectLanguage(query);
                            const lang = EMBEDDING_LANGUAGES.has(langResult.language) ? langResult.language : "en";

                            if (!EMBEDDING_LANGUAGES.has(langResult.language)) {
                                p.log.warn(
                                    `Query language "${langResult.language}" is not supported for semantic search. ` +
                                        `Supported: ${[...EMBEDDING_LANGUAGES].join(", ")}. ` +
                                        `Results may be less accurate. Use keyword search for best results with this language.`
                                );
                            }

                            const embedResult = await embedText(query, lang, "sentence");
                            queryEmbedding = new Float32Array(embedResult.vector);
                            spinner.stop("Query embedded");
                        } catch (err) {
                            spinner.stop("Embedding failed — falling back to keyword search");
                            p.log.warn(`Could not embed query: ${err}`);
                            results = store.search(store.chatIdOfContact(contact), query, searchOpts);

                            displayResults(results, contact.displayName);
                            store.close();
                            return;
                        }

                        if (opts.hybrid) {
                            results = store.hybridSearch(
                                store.chatIdOfContact(contact),
                                query,
                                queryEmbedding,
                                searchOpts
                            );
                        } else {
                            results = store.semanticSearch(store.chatIdOfContact(contact), queryEmbedding, searchOpts);
                        }
                    } else {
                        results = store.search(store.chatIdOfContact(contact), query, searchOpts);
                    }

                    displayResults(results, contact.displayName);
                } finally {
                    store.close();
                }

                p.outro(`${results?.length ?? 0} result(s) found.`);
            }
        );
}

// ── Export Command ────────────────────────────────────────────────────

function registerExportCommand(history: Command): void {
    history
        .command("export [chat]")
        .description("Export a chat, or every chat with --all, from the database (JSON, CSV, text or markdown)")
        .requiredOption("--format <fmt>", "Output format: json, csv, txt or md")
        .option("--all", "Every chat with messages in the range: one file each plus index.json (needs -o <dir>)")
        .option("--since <date>", "Start: YYYY-MM-DD or an ISO date-time with an offset")
        .option("--until <date>", "End: YYYY-MM-DD or an ISO date-time with an offset")
        .option("-o, --output <path>", "Output file (default: stdout); with --all, the folder")
        .action(
            async (
                chatQuery: string | undefined,
                opts: {
                    format: string;
                    all?: boolean;
                    since?: string;
                    until?: string;
                    output?: string;
                }
            ) => {
                if (!VALID_EXPORT_FORMATS.includes(opts.format as ExportFormat)) {
                    fail(`Invalid format "${opts.format}". Use: ${VALID_EXPORT_FORMATS.join(", ")}`);
                    return;
                }

                const format = opts.format as ExportFormat;

                if (opts.all && chatQuery) {
                    fail("Give a chat or --all, not both.");
                    return;
                }

                if (!opts.all && !chatQuery) {
                    fail(
                        `Give a chat, or --all with -o <dir>. Usage: ${toolCommand("telegram history export <chat> --format md")}`
                    );
                    return;
                }

                let since: Date | undefined;
                let until: Date | undefined;

                try {
                    since = opts.since ? parseDate(opts.since) : undefined;
                    until = opts.until ? parseDate(opts.until) : undefined;
                } catch (err) {
                    fail(err instanceof Error ? err.message : String(err));
                    return;
                }

                const store = new TelegramHistoryStore();
                store.open();

                try {
                    if (opts.all) {
                        if (!opts.output) {
                            fail("--all needs -o <dir>: it writes one file per chat and index.json there.");
                            return;
                        }

                        const dir = resolve(opts.output);
                        const index = await exportAllChats(store, { dir, format, since, until });
                        const total = index.chats.reduce((sum, chat) => sum + chat.messages, 0);
                        p.log.success(
                            `Exported ${formatNumber(index.chats.length)} chats (${formatNumber(total)} messages) to ${dir}; index: ${join(dir, "index.json")}`
                        );
                        return;
                    }

                    const chat = await resolveExportChat(store, chatQuery ?? "");

                    if (!chat) {
                        return;
                    }

                    // Page by page, like --all, so one large chat never sits in memory whole.
                    const exportOptions = { chatId: chat.chatId, title: chat.title, format, since, until };

                    if (opts.output) {
                        const outputPath = resolve(opts.output);
                        const written = await writeStaged(
                            outputPath,
                            (staged) =>
                                streamChatExport(store, { ...exportOptions, write: (chunk) => staged.write(chunk) }),
                            (result) => result !== null
                        );

                        if (!written) {
                            p.log.warn("No messages found in the specified range.");
                            return;
                        }

                        p.log.success(`Exported ${formatNumber(written.messages)} messages to ${outputPath}`);
                        return;
                    }

                    const written = await streamChatExport(store, {
                        ...exportOptions,
                        write: (chunk) => out.print(chunk),
                    });

                    if (!written) {
                        p.log.warn("No messages found in the specified range.");
                        return;
                    }

                    out.print("\n");
                } finally {
                    store.close();
                }
            }
        );
}

/** One chat that a query names: a watched contact or a chats row. */
interface ChatMatch {
    chatId: string;
    title: string;
    contact?: ContactConfig;
}

/**
 * The watched contacts and the stored chats that a query names, one entry per chat id. A watched user and a stored
 * channel that share a bare id are two entries, so the caller can refuse the query as ambiguous instead of picking one.
 */
function chatMatches(store: TelegramHistoryStore, contacts: ContactConfig[], query: string): ChatMatch[] {
    const byChat = new Map<string, ChatMatch>();
    const lower = query.trim().toLowerCase();
    const handle = lower.replace(/^@/, "");

    for (const contact of contacts) {
        const chatId = store.chatIdOfContact(contact);
        const named =
            contact.userId === query.trim() ||
            chatId === query.trim() ||
            contact.displayName.toLowerCase() === lower ||
            contact.username?.toLowerCase() === handle;

        if (named && !byChat.has(chatId)) {
            byChat.set(chatId, { chatId, title: contact.displayName, contact });
        }
    }

    for (const match of matchChatTarget(storedChatTargets(store), query)) {
        if (!byChat.has(match.chatId)) {
            byChat.set(match.chatId, { chatId: match.chatId, title: match.title });
        }
    }

    return [...byChat.values()];
}

/** The one chat a query names (chatMatches); prints the error and returns null for none or several. */
function singleChatMatch(store: TelegramHistoryStore, contacts: ContactConfig[], query: string): ChatMatch | null {
    const matches = chatMatches(store, contacts, query);

    if (matches.length === 1) {
        return matches[0];
    }

    if (matches.length === 0) {
        fail(
            `No watched or stored chat matches "${query}". Download it first, or list the chats with: ${toolCommand("telegram history chats")}`
        );
        return null;
    }

    fail(
        `"${query}" matches ${matches.length} chats; give the id:\n${matches.map((match) => `  ${match.chatId}  ${match.title}`).join("\n")}`
    );
    return null;
}

/** The chat to export: one watched or stored chat (singleChatMatch). */
async function resolveExportChat(
    store: TelegramHistoryStore,
    query: string
): Promise<{ chatId: string; title: string } | null> {
    const data = await new TelegramToolConfig().load();
    const match = singleChatMatch(store, data?.contacts ?? [], query);
    return match ? { chatId: match.chatId, title: match.title } : null;
}

// ── Stats Command ─────────────────────────────────────────────────────

function registerStatsCommand(history: Command): void {
    history
        .command("stats [contact]")
        .description("Show statistics about downloaded conversations")
        .action(async (contactName: string | undefined) => {
            p.intro(pc.bgMagenta(pc.white(" telegram history stats ")));

            const config = new TelegramToolConfig();
            const data = await config.load();

            if (!data) {
                fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                return;
            }

            const store = new TelegramHistoryStore();
            store.open();

            try {
                if (contactName) {
                    const contact = resolveContact(data.contacts, contactName);

                    if (contact === null) {
                        return;
                    }

                    if (!contact) {
                        fail(
                            `Contact "${contactName}" not found. Available: ${data.contacts.map((c) => c.displayName).join(", ")}`
                        );
                        return;
                    }

                    const stats = store.getStats(store.chatIdOfContact(contact));

                    if (stats.length === 0) {
                        p.log.warn(
                            `No messages downloaded for ${contact.displayName}. Run: ${toolCommand("telegram history download")}`
                        );
                        return;
                    }

                    const s = stats[0];
                    p.log.info(
                        `${pc.bold(contact.displayName)}\n` +
                            `  Total messages:    ${formatNumber(s.totalMessages)}\n` +
                            `  Sent:              ${formatNumber(s.outgoingMessages)}\n` +
                            `  Received:          ${formatNumber(s.incomingMessages)}\n` +
                            `  Embedded:          ${formatNumber(s.embeddedMessages)}\n` +
                            `  First message:     ${s.firstMessageDate ?? "—"}\n` +
                            `  Last message:      ${s.lastMessageDate ?? "—"}`
                    );
                } else {
                    const allStats = store.getStats();

                    if (allStats.length === 0) {
                        p.log.warn(`No messages downloaded yet. Run: ${toolCommand("telegram history download")}`);
                        return;
                    }

                    const contactMap = new Map<string, string>();

                    for (const c of data.contacts) {
                        contactMap.set(store.chatIdOfContact(c), c.displayName);
                    }

                    const rows = allStats.map((s) => [
                        contactMap.get(s.chatId) ?? s.chatId,
                        formatNumber(s.totalMessages),
                        formatNumber(s.incomingMessages),
                        formatNumber(s.outgoingMessages),
                        formatNumber(s.embeddedMessages),
                        s.firstMessageDate?.slice(0, 10) ?? "—",
                        s.lastMessageDate?.slice(0, 10) ?? "—",
                    ]);

                    const totalMessages = allStats.reduce((sum, s) => sum + s.totalMessages, 0);
                    const totalEmbedded = allStats.reduce((sum, s) => sum + s.embeddedMessages, 0);

                    out.println();
                    out.println(
                        formatTable(rows, ["Contact", "Total", "In", "Out", "Embedded", "First", "Last"], {
                            alignRight: [1, 2, 3, 4],
                        })
                    );
                    out.println();

                    p.log.info(
                        `${pc.bold("Summary")}: ${formatNumber(totalMessages)} messages across ${allStats.length} contact(s), ` +
                            `${formatNumber(totalEmbedded)} embedded`
                    );
                }
            } finally {
                store.close();
            }

            p.outro("Done.");
        });
}

// ── Query Command ─────────────────────────────────────────────────────

function registerQueryCommand(history: Command): void {
    history
        .command("query")
        .description("Query messages with filters, auto-fetching missing ranges")
        .requiredOption("--from <contact>", "Contact name or ID")
        .option("--since <date>", "Start date (natural language or YYYY-MM-DD)")
        .option("--until <date>", "End date (natural language or YYYY-MM-DD)")
        .option("--sender <who>", "Filter by sender: me, them, any", "any")
        .option("--text <pattern>", "Text pattern to search")
        .option("--local-only", "Don't fetch from Telegram, only search local DB")
        .option(
            "--limit <n>",
            "Max results (the newest n). Without --sender or --text it also caps the Telegram refresh of the range; with a filter the refresh fetches the whole range",
            parsePositiveInt("--limit")
        )
        .action(
            async (opts: {
                from: string;
                since?: string;
                until?: string;
                sender: string;
                text?: string;
                localOnly?: boolean;
                limit?: number;
            }) => {
                const config = new TelegramToolConfig();
                const data = await config.load();

                if (!data) {
                    fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                    return;
                }

                const contact = resolveContact(data.contacts, opts.from);

                if (contact === null) {
                    return;
                }

                if (!contact) {
                    fail(
                        `Contact "${opts.from}" not found. Available: ${data.contacts.map((c) => c.displayName).join(", ")}`
                    );
                    return;
                }

                const since = opts.since ? (parseDateNatural(opts.since) ?? undefined) : undefined;
                const until = opts.until ? (parseDateNatural(opts.until) ?? undefined) : undefined;

                if (opts.since && !since) {
                    fail(`Invalid --since date: "${opts.since}"`);
                    return;
                }

                if (opts.until && !until) {
                    fail(`Invalid --until date: "${opts.until}"`);
                    return;
                }

                const store = new TelegramHistoryStore();
                store.open();
                let client: TGClient | null = null;

                try {
                    if (!opts.localOnly) {
                        client = await connectOrFail(config);

                        if (!client) {
                            return;
                        }

                        if (since || until) {
                            const peer = await typedPeerOfContact(client, store, contact);

                            if (!peer) {
                                fail(
                                    `${contact.displayName}: the dialog list has no chat with id ${contact.userId} of its type, so there is no typed peer to ask Telegram with. Check it with ${toolCommand("telegram history chats")}, or use --local-only.`
                                );
                                return;
                            }

                            await syncChatWithReport({
                                client,
                                store,
                                chatId: store.chatIdOfContact(contact),
                                peer,
                                title: contact.displayName,
                                since: since ?? new Date(0),
                                until: until ?? new Date(),
                                // The newest n of the range are the newest n results only without a filter; with one,
                                // a match may be older than the newest n messages, so the refresh reads the whole range.
                                limit: opts.sender === "any" && !opts.text ? opts.limit : undefined,
                            });
                        }
                    }

                    const results = store.queryMessages(store.chatIdOfContact(contact), {
                        sender: opts.sender as "me" | "them" | "any",
                        since,
                        until,
                        textPattern: opts.text,
                        limit: opts.limit,
                    });

                    for (const msg of results) {
                        const direction = msg.is_outgoing ? "\u2192" : "\u2190";
                        const date = new Date(msg.date_unix * 1000).toLocaleString();
                        const text = msg.text ?? "[media]";
                        out.println(`${date} ${direction} ${text}`);
                    }

                    out.println(`\n${results.length} message(s) found`);
                } finally {
                    store.close();

                    if (client) {
                        await client.disconnect();
                    }
                }
            }
        );
}

// ── Attachments Commands ──────────────────────────────────────────────

interface FetchOptions {
    from: string;
    messageId?: number;
    attachmentIndex?: number;
    output?: string;
    all?: boolean;
    kinds?: string;
    maxSize?: number;
    since?: string;
    until?: string;
    outputDir?: string;
}

interface BulkFetchOptions {
    filter: AttachmentFilter;
    since?: Date;
    until?: Date;
}

/** Reads the --all filters. Prints the error and returns null on a bad value. */
function parseBulkFetchOptions(opts: FetchOptions): BulkFetchOptions | null {
    try {
        const kinds = opts.kinds ? parseAttachmentKinds(opts.kinds) : undefined;

        if (opts.maxSize !== undefined && !(opts.maxSize > 0)) {
            throw new Error("--max-size needs a number of MB above 0");
        }

        return {
            filter: { kinds, maxSizeBytes: opts.maxSize !== undefined ? opts.maxSize * 1024 * 1024 : undefined },
            since: opts.since ? parseDate(opts.since) : undefined,
            until: opts.until ? parseDate(opts.until) : undefined,
        };
    } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
        return null;
    }
}

/**
 * The chat to fetch from: one watched or stored chat (an ambiguous query is refused), else a chat of the dialog list,
 * so the downloader gets a real peer.
 */
async function resolveFromChat(
    client: TGClient,
    store: TelegramHistoryStore,
    contacts: ContactConfig[],
    query: string
): Promise<ChatTarget | null> {
    const matches = chatMatches(store, contacts, query);

    if (matches.length > 1) {
        singleChatMatch(store, contacts, query); // prints the matches
        return null;
    }

    const match = matches.at(0);
    const fromContact = match?.contact ? targetFromContact(match.contact, store) : null;

    if (fromContact) {
        return fromContact;
    }

    // A watched group without a typed peer row, a stored chat, or a new query: the marked id or the query goes to the
    // stored-peer path or the dialog list, never a bare id to GramJS.
    const resolved = await resolveDialogTargets(client, store, [match?.chatId ?? query], undefined);
    return resolved?.targets[0] ?? null;
}

/**
 * The chat id for a command that only reads the database: one watched or stored chat (singleChatMatch). It neither
 * connects to Telegram nor writes anything. Prints the error and returns null for none or several.
 */
function resolveChatForDatabase(store: TelegramHistoryStore, contacts: ContactConfig[], query: string): string | null {
    return singleChatMatch(store, contacts, query)?.chatId ?? null;
}

function registerAttachmentsCommand(history: Command): void {
    const attachments = history.command("attachments").description("Manage message attachments");

    attachments
        .command("list")
        .description("List the indexed attachments of a chat")
        .requiredOption("--from <chat>", "A watched contact, or any chat: its id, @username or title")
        .option("--since <date>", "Start date")
        .option("--until <date>", "End date")
        .option("--message-id <id>", "Specific message ID", parsePositiveInt("--message-id"))
        .action(async (opts: { from: string; since?: string; until?: string; messageId?: number }) => {
            const config = new TelegramToolConfig();
            const data = await config.load();

            if (!data) {
                fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                return;
            }

            const store = new TelegramHistoryStore();

            try {
                store.open();
                const chatId = resolveChatForDatabase(store, data.contacts, opts.from);

                if (!chatId) {
                    return;
                }

                if (opts.messageId) {
                    const atts = store.getAttachments(chatId, opts.messageId);

                    for (const att of atts) {
                        const dl = att.is_downloaded ? "dl" : "--";
                        out.println(
                            `  [${dl}] ${att.kind} idx=${att.attachment_index} ${att.file_name ?? ""} ${att.file_size ? `(${att.file_size}b)` : ""}`
                        );
                    }
                } else {
                    const since = opts.since ? (parseDateNatural(opts.since) ?? undefined) : undefined;
                    const until = opts.until ? (parseDateNatural(opts.until) ?? undefined) : undefined;
                    const atts = store.listAttachments(chatId, { since, until });

                    for (const att of atts) {
                        const dl = att.is_downloaded ? "dl" : "--";
                        out.println(
                            `msg:${att.message_id} [${dl}] ${att.kind} idx=${att.attachment_index} ${att.file_name ?? ""}`
                        );
                    }

                    out.println(`\n${atts.length} attachment(s)`);
                }
            } finally {
                store.close();
            }
        });

    attachments
        .command("fetch")
        .description("Download one attachment, or every attachment of a chat with --all")
        .requiredOption("--from <chat>", "A watched contact, or any chat: its id, @username or title")
        .option("--message-id <id>", "Message ID (one attachment)", parsePositiveInt("--message-id"))
        .option("--attachment-index <n>", "Attachment index (one attachment; default 0)", parseAttachmentIndex)
        .option("--output <path>", "Output file path (one attachment)")
        .option("--all", "Every indexed attachment of the chat that the filters keep")
        .option("--kinds <list>", `With --all, a comma list of: ${ATTACHMENT_KINDS.join(", ")}`)
        .option("--max-size <MB>", "With --all, skip files larger than this many MB", parseFloat)
        .option("--since <date>", "With --all, messages from this date (YYYY-MM-DD or an ISO date-time)")
        .option("--until <date>", "With --all, messages up to this date (YYYY-MM-DD or an ISO date-time)")
        .option("--output-dir <dir>", "With --all, the folder for the files (default: the chat's attachments folder)")
        .action(async (opts: FetchOptions) => {
            if (Boolean(opts.all) === (opts.messageId !== undefined)) {
                fail("Give --message-id for one attachment, or --all for every attachment of the chat.");
                return;
            }

            if (opts.all && (opts.output !== undefined || opts.attachmentIndex !== undefined)) {
                fail("--output and --attachment-index go with --message-id; with --all, use --output-dir.");
                return;
            }

            const bulk = opts.all ? parseBulkFetchOptions(opts) : undefined;

            if (bulk === null) {
                return;
            }

            if (!opts.all && (opts.kinds || opts.maxSize !== undefined || opts.since || opts.until || opts.outputDir)) {
                fail("--kinds, --max-size, --since, --until and --output-dir go with --all.");
                return;
            }

            const config = new TelegramToolConfig();
            const data = await config.load();

            if (!data) {
                fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                return;
            }

            const client = await connectOrFail(config);

            if (!client) {
                return;
            }

            const store = new TelegramHistoryStore();

            try {
                store.open();
                const target = await resolveFromChat(client, store, data.contacts, opts.from);

                if (!target) {
                    return;
                }

                const downloader = new AttachmentDownloader(client, store);

                if (opts.messageId !== undefined) {
                    const result = await downloader.download(target.chatId, opts.messageId, opts.attachmentIndex ?? 0, {
                        outputPath: opts.output,
                        peer: target.peer,
                    });

                    out.println(`Downloaded to: ${result.path}`);
                    out.println(`Size: ${result.size} bytes`);
                    out.println(`SHA-256: ${result.sha256}`);
                    return;
                }

                if (!bulk) {
                    return;
                }

                const kinds = bulk.filter.kinds ? [...bulk.filter.kinds] : undefined;
                // The kinds filter runs in SQL, and the rows come ATTACHMENT_PAGE at a time: a large chat is never
                // loaded whole.
                const summary = await fetchAttachmentPages({
                    downloader,
                    filter: bulk.filter,
                    readPage: (after) =>
                        store.listAttachments(target.chatId, {
                            since: bulk.since,
                            until: bulk.until,
                            kinds,
                            after: after && { messageId: after.message_id, attachmentIndex: after.attachment_index },
                            limit: ATTACHMENT_PAGE,
                        }),
                    peer: target.peer,
                    outputDir: opts.outputDir ? resolve(opts.outputDir) : undefined,
                    onFetched: (_row, result) =>
                        ui.dim(`${target.title}: ${result.path} (${formatBytes(result.size)})`),
                    onFailed: (row, err) =>
                        logger.warn(
                            `${target.title}: message ${row.message_id} attachment ${row.attachment_index} failed: ${err instanceof Error ? err.message : String(err)}`
                        ),
                });

                out.println(
                    `${target.title}: ${summary.indexed} indexed, ${summary.fetched} fetched, ${summary.skipped} skipped, ${summary.failed} failed, ${formatBytes(summary.bytes)}`
                );

                if (summary.failed > 0) {
                    fail(`${summary.failed} attachment(s) failed; the warning lines above name them.`);
                }
            } finally {
                store.close();
                await client.disconnect();
            }
        });
}

// ── Registration ──────────────────────────────────────────────────────

export function registerHistoryCommand(program: Command): void {
    const history = program.command("history").description("Download, search, and export conversation history");

    registerChatsCommand(history);
    registerDownloadCommand(history);
    registerEmbedCommand(history);
    registerSearchCommand(history);
    registerExportCommand(history);
    registerStatsCommand(history);
    registerQueryCommand(history);
    registerAttachmentsCommand(history);
}
