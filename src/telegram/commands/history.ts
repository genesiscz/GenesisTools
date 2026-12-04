import { resolve } from "node:path";
import { isInteractive } from "@genesiscz/utils/cli/is-interactive";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { parseDate } from "@genesiscz/utils/date";
import { formatNumber } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { detectLanguage, embedText } from "@genesiscz/utils/macos/nlp";
import * as p from "@genesiscz/utils/prompts/p";
import { formatTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import pc from "picocolors";
import { AttachmentDownloader } from "../lib/AttachmentDownloader";
import { parseDate as parseDateNatural } from "../lib/DateParser";
import { downloadContact, embedMessages, syncChatWithReport } from "../lib/download";
import { type ExportFormat, formatMessages, VALID_EXPORT_FORMATS } from "../lib/export";
import { displayResults } from "../lib/search";
import { openClient, TelegramSessionError } from "../lib/session";
import { TelegramHistoryStore } from "../lib/TelegramHistoryStore";
import { TelegramToolConfig } from "../lib/TelegramToolConfig";
import type { TGClient } from "../lib/TGClient";
import type { ContactConfig, SearchResult } from "../lib/types";
import { EMBEDDING_LANGUAGES } from "../lib/types";

// ── Helpers ───────────────────────────────────────────────────────────

/** Prints the error and makes the command exit 1, so an agent can tell a failure from an empty result. */
function fail(message: string): void {
    p.log.error(message);
    process.exitCode = 1;
}

async function connectOrFail(config: TelegramToolConfig): Promise<TGClient | null> {
    try {
        return await openClient(config);
    } catch (err) {
        if (err instanceof TelegramSessionError) {
            fail(err.message);
            return null;
        }

        throw err;
    }
}

/** --embed or --no-embed decide; with neither, ask in a terminal and skip without one. */
async function shouldEmbedNow(flag: boolean | undefined, contacts: ContactConfig[]): Promise<boolean> {
    if (flag !== undefined) {
        return flag;
    }

    if (!isInteractive()) {
        const target = contacts.length === 1 ? `"${contacts[0].displayName}"` : "--all";
        p.log.info(
            `Embeddings skipped: no terminal to ask in and no --embed. To make them: ${toolCommand(`telegram history embed ${target}`)}`
        );
        return false;
    }

    const answer = await p.confirm({
        message: "Generate semantic embeddings for new messages?",
        initialValue: true,
        cancel: "back",
    });

    return !p.isCancel(answer) && answer === true;
}

function resolveContact(contacts: ContactConfig[], nameOrId: string): ContactConfig | undefined {
    const lower = nameOrId.toLowerCase();

    return contacts.find(
        (c) =>
            c.userId === nameOrId ||
            c.displayName.toLowerCase() === lower ||
            c.username?.toLowerCase() === lower ||
            c.username?.toLowerCase() === lower.replace(/^@/, "")
    );
}

// ── Download Command ──────────────────────────────────────────────────

function registerDownloadCommand(history: Command): void {
    history
        .command("download [contact]")
        .description("Download conversation history to local SQLite database")
        .option("--since <date>", "Start date (YYYY-MM-DD)")
        .option("--until <date>", "End date (YYYY-MM-DD)")
        .option("--limit <n>", "Max messages to download", parseInt)
        .option("--all", "Download all configured contacts")
        .option("--embed", "Make semantic embeddings after the download, without asking")
        .option("--no-embed", "Skip the embeddings, without asking")
        .action(
            async (
                contactName: string | undefined,
                opts: {
                    since?: string;
                    until?: string;
                    limit?: number;
                    all?: boolean;
                    embed?: boolean;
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

                const contacts = data.contacts;

                if (contacts.length === 0) {
                    fail(`No contacts configured. Run: ${toolCommand("telegram configure")}`);
                    return;
                }

                let targetContacts: ContactConfig[];

                if (opts.all) {
                    targetContacts = contacts;
                } else if (contactName) {
                    const found = resolveContact(contacts, contactName);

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
                store.open();

                const since = opts.since ? parseDate(opts.since) : undefined;
                const until = opts.until ? parseDate(opts.until) : undefined;

                try {
                    for (const contact of targetContacts) {
                        const ok = await downloadContact(client, store, contact, {
                            since,
                            until,
                            limit: opts.limit,
                        });

                        if (!ok) {
                            process.exitCode = 1;
                        }
                    }

                    if (await shouldEmbedNow(opts.embed, targetContacts)) {
                        for (const contact of targetContacts) {
                            const embedSpinner = p.spinner();
                            embedSpinner.start(`Embedding ${contact.displayName}...`);

                            const { embedded, skipped, unsupportedLangs } = await embedMessages(store, contact.userId);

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

                    const { embedded, skipped, unsupportedLangs } = await embedMessages(store, contact.userId);

                    const total = store.getEmbeddedCount(contact.userId);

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
        .option("--limit <n>", "Max results (default: 20)", parseInt)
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
                            results = store.search(contact.userId, query, searchOpts);

                            displayResults(results, contact.displayName);
                            store.close();
                            return;
                        }

                        if (opts.hybrid) {
                            results = store.hybridSearch(contact.userId, query, queryEmbedding, searchOpts);
                        } else {
                            results = store.semanticSearch(contact.userId, queryEmbedding, searchOpts);
                        }
                    } else {
                        results = store.search(contact.userId, query, searchOpts);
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
        .command("export <contact>")
        .description("Export conversation to file (JSON, CSV, or plain text)")
        .requiredOption("--format <fmt>", "Output format: json, csv, or txt")
        .option("--since <date>", "Start date (YYYY-MM-DD)")
        .option("--until <date>", "End date (YYYY-MM-DD)")
        .option("-o, --output <path>", "Output file path (default: stdout)")
        .action(
            async (
                contactName: string,
                opts: {
                    format: string;
                    since?: string;
                    until?: string;
                    output?: string;
                }
            ) => {
                if (!VALID_EXPORT_FORMATS.includes(opts.format as ExportFormat)) {
                    fail(`Invalid format "${opts.format}". Use: ${VALID_EXPORT_FORMATS.join(", ")}`);
                    return;
                }

                const config = new TelegramToolConfig();
                const data = await config.load();

                if (!data) {
                    fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                    return;
                }

                const contact = resolveContact(data.contacts, contactName);

                if (!contact) {
                    fail(
                        `Contact "${contactName}" not found. Available: ${data.contacts.map((c) => c.displayName).join(", ")}`
                    );
                    return;
                }

                const store = new TelegramHistoryStore();
                store.open();

                const since = opts.since ? parseDate(opts.since) : undefined;
                const until = opts.until ? parseDate(opts.until) : undefined;

                const messages = store.getByDateRange(contact.userId, since, until);
                store.close();

                if (messages.length === 0) {
                    p.log.warn("No messages found in the specified range.");
                    return;
                }

                const output = formatMessages(messages, opts.format as ExportFormat, contact.displayName);

                if (opts.output) {
                    const outputPath = resolve(opts.output);
                    await Bun.write(outputPath, output);
                    p.log.success(`Exported ${formatNumber(messages.length)} messages to ${outputPath}`);
                } else {
                    out.println(output);
                }
            }
        );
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

                    if (!contact) {
                        fail(
                            `Contact "${contactName}" not found. Available: ${data.contacts.map((c) => c.displayName).join(", ")}`
                        );
                        return;
                    }

                    const stats = store.getStats(contact.userId);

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
                        contactMap.set(c.userId, c.displayName);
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
        .option("--limit <n>", "Max results", parseInt)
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
                            await syncChatWithReport({
                                client,
                                store,
                                chatId: contact.userId,
                                title: contact.displayName,
                                since: since ?? new Date(0),
                                until: until ?? new Date(),
                            });
                        }
                    }

                    const results = store.queryMessages(contact.userId, {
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

function registerAttachmentsCommand(history: Command): void {
    const attachments = history.command("attachments").description("Manage message attachments");

    attachments
        .command("list")
        .description("List attachment metadata for a contact")
        .requiredOption("--from <contact>", "Contact name or ID")
        .option("--since <date>", "Start date")
        .option("--until <date>", "End date")
        .option("--message-id <id>", "Specific message ID", parseInt)
        .action(async (opts: { from: string; since?: string; until?: string; messageId?: number }) => {
            const config = new TelegramToolConfig();
            const data = await config.load();

            if (!data) {
                fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                return;
            }

            const contact = resolveContact(data.contacts, opts.from);

            if (!contact) {
                fail(
                    `Contact "${opts.from}" not found. Available: ${data.contacts.map((c) => c.displayName).join(", ")}`
                );
                return;
            }

            const store = new TelegramHistoryStore();
            store.open();

            try {
                if (opts.messageId) {
                    const atts = store.getAttachments(contact.userId, opts.messageId);

                    for (const att of atts) {
                        const dl = att.is_downloaded ? "dl" : "--";
                        out.println(
                            `  [${dl}] ${att.kind} idx=${att.attachment_index} ${att.file_name ?? ""} ${att.file_size ? `(${att.file_size}b)` : ""}`
                        );
                    }
                } else {
                    const since = opts.since ? (parseDateNatural(opts.since) ?? undefined) : undefined;
                    const until = opts.until ? (parseDateNatural(opts.until) ?? undefined) : undefined;
                    const atts = store.listAttachments(contact.userId, { since, until });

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
        .description("Download a specific attachment")
        .requiredOption("--from <contact>", "Contact name or ID")
        .requiredOption("--message-id <id>", "Message ID", parseInt)
        .option("--attachment-index <n>", "Attachment index (default 0)", parseInt, 0)
        .option("--output <path>", "Output file path")
        .action(async (opts: { from: string; messageId: number; attachmentIndex: number; output?: string }) => {
            const config = new TelegramToolConfig();
            const data = await config.load();

            if (!data) {
                fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                return;
            }

            const contact = resolveContact(data.contacts, opts.from);

            if (!contact) {
                fail(
                    `Contact "${opts.from}" not found. Available: ${data.contacts.map((c) => c.displayName).join(", ")}`
                );
                return;
            }

            const client = await connectOrFail(config);

            if (!client) {
                return;
            }

            const store = new TelegramHistoryStore();
            store.open();

            try {
                const downloader = new AttachmentDownloader(client, store);
                const result = await downloader.download(
                    contact.userId,
                    opts.messageId,
                    opts.attachmentIndex,
                    opts.output
                );

                out.println(`Downloaded to: ${result.path}`);
                out.println(`Size: ${result.size} bytes`);
                out.println(`SHA-256: ${result.sha256}`);
            } finally {
                store.close();
                await client.disconnect();
            }
        });
}

// ── Registration ──────────────────────────────────────────────────────

export function registerHistoryCommand(program: Command): void {
    const history = program.command("history").description("Download, search, and export conversation history");

    registerDownloadCommand(history);
    registerEmbedCommand(history);
    registerSearchCommand(history);
    registerExportCommand(history);
    registerStatsCommand(history);
    registerQueryCommand(history);
    registerAttachmentsCommand(history);
}
