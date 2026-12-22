import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Sql } from "@app/bazar/lib/store/db";
import { PLAIN_HEADERS, TRANSPORTS, type TransportOptions } from "@app/fetch/lib/transports";
import type { HttpTransport, TransportName, TransportRequest, TransportResponse } from "@app/fetch/lib/types";
import { compressBytes, DEFAULT_ZSTD_LEVEL, decompressBytes } from "@genesiscz/utils/compress";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    defaultRuleContext,
    graceMinutesFor,
    kickDrainer,
    loadRmConfig,
    moveToTrash,
    planRemoval,
    retentionMayMove,
    rmCallerFromRuntime,
} from "@genesiscz/utils/rm";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { escapeTerminalControls } from "@genesiscz/utils/string";

const log = logger.child({ component: "bazar:http" });
const DAY_MS = 86_400_000;
/** Archive writes in flight at most; one more is written before record() returns, so a slow disk slows the fetch. */
const MAX_PENDING_WRITES = 8;

/**
 * One wire request, in full: what was sent, what came back (headers and the whole body), how long it took, and the
 * error when there was no answer (a timeout, a reset, an abort by the run deadline). sent=false is a request the
 * pacing layer refused before the network (a cooldown, the wait limit), so it has no response.
 */
export interface RequestLogEntry {
    at: string;
    source: string;
    runId: number | null;
    transport: TransportName | null;
    sent: boolean;
    /** POST only on an entry that was refused before the network: Fetcher sends GET only. */
    request: { url: string; method: "GET" | "POST"; headers: Record<string, string>; timeoutMs: number | null };
    response: { status: number; headers: Record<string, string>; body: string } | null;
    error: { name: string; message: string } | null;
    durationMs: number;
    note: string | null;
}

/** Header names whose value is a credential. They are compared in lower case. */
const SECRET_HEADERS = new Set([
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "x-csrf-token",
    "x-xsrf-token",
]);
/** A query parameter whose name has one of these words (access_token, apiKey, sid) holds a credential. */
const SECRET_PARAM_WORDS = new Set([
    "token",
    "secret",
    "password",
    "passwd",
    "pwd",
    "auth",
    "session",
    "sessionid",
    "sid",
    "sig",
    "signature",
    "key",
    "apikey",
    "accesskey",
    "credential",
    "credentials",
    "code",
    "jwt",
]);
const REDACTED = "[redacted]";

function redactHeaders(headers: Record<string, string>): Record<string, string> {
    return Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [
            name,
            SECRET_HEADERS.has(name.toLowerCase()) ? REDACTED : value,
        ])
    );
}

function isSecretParam(name: string): boolean {
    return name
        .split(/[^a-zA-Z0-9]+|(?<=[a-z0-9])(?=[A-Z])/)
        .some((word) => SECRET_PARAM_WORDS.has(word.toLowerCase()));
}

/** The URL with its user info and every credential-like query value replaced. A URL that does not parse stays. */
/**
 * The STATUS cell of the request inventory. A stored error starts with remote text (a refusal reason, a server
 * message), so control characters are escaped before the cell reaches a terminal.
 */
export function requestStatusLabel(row: { sent: number; error: string | null; status: number | null }): string {
    if (row.sent === 0) {
        return "refused";
    }

    if (row.error) {
        return escapeTerminalControls(row.error.split(":")[0] || "error");
    }

    return String(row.status);
}

export function redactUrl(url: string): string {
    if (!URL.canParse(url)) {
        return url;
    }

    const parsed = new URL(url);
    let changed = false;

    if (parsed.username || parsed.password) {
        parsed.username = parsed.password ? REDACTED : "";
        parsed.password = "";
        changed = true;
    }

    for (const name of new Set(parsed.searchParams.keys())) {
        if (isSecretParam(name)) {
            parsed.searchParams.set(name, REDACTED);
            changed = true;
        }
    }

    return changed ? parsed.href : url;
}

/**
 * The copy of an entry that may be stored: credential headers (Authorization, Cookie, Set-Cookie and the like) and
 * credential query values are replaced. What went on the wire is not changed; only the diagnostic copy is.
 */
export function redactEntry(entry: RequestLogEntry): RequestLogEntry {
    const url = redactUrl(entry.request.url);

    return {
        ...entry,
        request: { ...entry.request, url, headers: redactHeaders(entry.request.headers) },
        // A fetch error often quotes the URL it failed on.
        error: entry.error ? { ...entry.error, message: entry.error.message.split(entry.request.url).join(url) } : null,
        response: entry.response ? { ...entry.response, headers: redactHeaders(entry.response.headers) } : null,
    };
}

/** Records one request. It never throws: a failed write is logged and the fetch goes on. */
export interface RequestRecorder {
    record(entry: RequestLogEntry): void;
    /** Resolves once every archive write started so far has finished (or failed and was logged). */
    flush?(): Promise<void>;
}

export interface StoredRequest extends RequestLogEntry {
    id: number | null;
    file: string;
}

export function requestLogRoot(): string {
    return toolDataDir("bazar", "requests");
}

export function memoryRequestRecorder(): RequestRecorder & { entries: RequestLogEntry[] } {
    const entries: RequestLogEntry[] = [];
    return { entries, record: (entry) => entries.push(entry) };
}

function errorOf(error: unknown): { name: string; message: string } {
    if (error instanceof Error) {
        return { name: error.name, message: error.message };
    }

    return { name: "Error", message: String(error) };
}

/**
 * Wraps every Fetcher transport so each wire request is recorded: every redirect hop and the chrome retry of an
 * "auto" fetch are their own entries, and a 404 or 410 keeps its body even though Fetcher throws for it.
 * The inner transport is built on its first use, as Fetcher itself does.
 */
export function recordingTransports(input: {
    source: string;
    runId: number | null;
    recorder: RequestRecorder;
    options?: TransportOptions;
    now?: () => Date;
    /** Tests pass fake transports here; by default each one comes from Fetcher's TRANSPORTS table. */
    inner?: Partial<Record<TransportName, HttpTransport>>;
}): Record<TransportName, HttpTransport> {
    const now = input.now ?? (() => new Date());
    const options = input.options ?? { chrome: {} };

    function wrap(name: TransportName): HttpTransport {
        let inner: HttpTransport | null = input.inner?.[name] ?? null;
        const get = (): HttpTransport => {
            inner ??= TRANSPORTS[name](options);
            return inner;
        };

        return {
            name,
            async send(request: TransportRequest): Promise<TransportResponse> {
                const at = now();
                const started = performance.now();
                const base = {
                    at: at.toISOString(),
                    source: input.source,
                    runId: input.runId,
                    transport: name,
                    sent: true,
                    // The headers that go out: plain merges its defaults under the caller's; chrome adds its own set.
                    request: {
                        url: request.url,
                        method: "GET" as const,
                        headers: name === "plain" ? { ...PLAIN_HEADERS, ...request.headers } : request.headers,
                        timeoutMs: request.timeoutMs,
                    },
                    note: name === "chrome" ? "libcurl-impersonate also sends its Chrome header set" : null,
                };

                try {
                    const response = await get().send(request);
                    input.recorder.record({
                        ...base,
                        response: { status: response.status, headers: response.headers, body: response.body },
                        error: null,
                        durationMs: Math.round(performance.now() - started),
                    });
                    return response;
                } catch (error) {
                    input.recorder.record({
                        ...base,
                        response: null,
                        error: errorOf(error),
                        durationMs: Math.round(performance.now() - started),
                    });
                    throw error;
                }
            },
            async close() {
                if (inner) {
                    await inner.close();
                }
            },
        };
    }

    return { plain: wrap("plain"), chrome: wrap("chrome") };
}

function dayOf(at: string): string {
    return at.slice(0, 10);
}

/** A request that needs a look shows on the console; a normal one (a 404 or 410 included: a probe's "gone") stays in the day log. */
function needsAttention(entry: RequestLogEntry): boolean {
    const status = entry.response?.status;
    return (
        !entry.sent ||
        entry.error !== null ||
        status === 403 ||
        status === 429 ||
        (status !== undefined && status >= 500)
    );
}

function logLine(entry: RequestLogEntry, line: Record<string, unknown>): void {
    if (needsAttention(entry)) {
        log.warn(line, "bazar request needs attention");
        return;
    }

    log.debug(line, "bazar request");
}

/** Compresses and writes one archive file off the fetch path. A failure is logged, never thrown. */
async function writeArchive(input: {
    dir: string;
    file: string;
    text: string;
    line: Record<string, unknown>;
}): Promise<boolean> {
    try {
        // Response bodies are kept whole, so only this account reads them.
        await mkdir(input.dir, { recursive: true, mode: 0o700 });
        const archive = await Bun.zstdCompress(Buffer.from(input.text), { level: DEFAULT_ZSTD_LEVEL });
        await writeFile(input.file, archive, { mode: 0o600 });
        return true;
    } catch (err) {
        log.warn({ err, ...input.line, file: input.file }, "bazar request file could not be written");
        return false;
    }
}

/** Numbers the archive files of this process. Per recorder it would let two recorders of one root reuse a name. */
let fileSeq = 0;

/**
 * Writes each entry, credentials redacted (redactEntry), as a compressed JSON file under requests/<day>/, adds an index row to bazar.db when a writer
 * handle is given (a read-only command passes none), and puts one line in the day log so rg finds it there too.
 * The file is compressed and written asynchronously (at most MAX_PENDING_WRITES at once; past that the write happens
 * before record() returns), so a large body does not hold the fetch. flush() waits for the writes in flight.
 */
export function createRequestRecorder(input: {
    root?: string;
    sql?: Sql | null;
    enabled?: boolean;
}): RequestRecorder & { flush(): Promise<void> } {
    const root = input.root ?? requestLogRoot();
    const pending = new Set<Promise<void>>();
    let rootClosed = false;

    return {
        async flush() {
            while (pending.size > 0) {
                await Promise.all([...pending]);
            }
        },
        record(wireEntry) {
            const entry = redactEntry(wireEntry);
            // UTF-8 bytes, not UTF-16 code units: "ž" is 2 bytes on the wire and in this column.
            const bytes = Buffer.byteLength(entry.response?.body ?? "", "utf8");
            const line = {
                source: entry.source,
                runId: entry.runId,
                transport: entry.transport,
                sent: entry.sent,
                url: entry.request.url,
                status: entry.response?.status ?? null,
                durationMs: entry.durationMs,
                bytes,
                error: entry.error,
                note: entry.note,
            };

            if (input.enabled === false) {
                logLine(entry, line);
                return;
            }

            try {
                if (!rootClosed) {
                    // A mode counts only when a path is made. This also closes the files and day folders of earlier versions.
                    mkdirSync(root, { recursive: true, mode: 0o700 });
                    chmodSync(root, 0o700);
                    rootClosed = true;
                }

                fileSeq++;
                const dir = join(root, dayOf(entry.at));
                const stamp = entry.at.slice(11, 23).replace(/[:.]/g, "");
                const file = join(
                    dir,
                    `${stamp}-${process.pid}-${fileSeq}-${entry.source}-${entry.transport ?? "refused"}.json.zst`
                );
                const text = SafeJSON.stringify(entry, { strict: true });

                const indexRow = () =>
                    input.sql
                        ?.query<
                            never,
                            [
                                string,
                                number | null,
                                string,
                                string | null,
                                number,
                                string,
                                number | null,
                                number,
                                string | null,
                                number,
                                string,
                            ]
                        >(
                            `INSERT INTO requests (at, run_id, source, transport, sent, url, status, duration_ms, error, response_bytes, file)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
                        )
                        .run(
                            entry.at,
                            entry.runId,
                            entry.source,
                            entry.transport,
                            entry.sent ? 1 : 0,
                            entry.request.url,
                            entry.response?.status ?? null,
                            entry.durationMs,
                            entry.error ? `${entry.error.name}: ${entry.error.message}` : null,
                            bytes,
                            file
                        );

                if (pending.size < MAX_PENDING_WRITES) {
                    const write = writeArchive({ dir, file, text, line })
                        .then((written) => {
                            if (written) {
                                indexRow();
                            }
                        })
                        .catch((err) => {
                            log.warn({ err, ...line, file }, "bazar request could not be indexed");
                        })
                        .finally(() => pending.delete(write));
                    pending.add(write);
                } else {
                    mkdirSync(dir, { recursive: true, mode: 0o700 });
                    writeFileSync(file, compressBytes(text), { mode: 0o600 });
                    indexRow();
                }

                logLine(entry, { ...line, file });
            } catch (err) {
                log.warn({ err, ...line }, "bazar request could not be logged; the fetch goes on");
            }
        },
    };
}

function isRequestLogEntry(value: unknown): value is RequestLogEntry {
    return value !== null && typeof value === "object" && "request" in value && "source" in value && "sent" in value;
}

export function readRequestFile(file: string): RequestLogEntry {
    const text = new TextDecoder().decode(decompressBytes(readFileSync(file)));
    const value: unknown = SafeJSON.parse(text, { strict: true });

    if (!isRequestLogEntry(value)) {
        throw new Error(`${file} is not a bazar request log entry`);
    }

    return value;
}

/** Pure: which day folders are older than keepDays. A folder whose name is not a date is kept. */
export function expiredRequestDays(input: { days: readonly string[]; now: Date; keepDays: number }): string[] {
    return input.days.filter((day) => {
        const start = Date.parse(`${day}T00:00:00.000Z`);
        return !Number.isNaN(start) && input.now.getTime() - start >= (input.keepDays + 1) * DAY_MS;
    });
}

/** The first instant that is not expired: the start of the oldest UTC day expiredRequestDays keeps. */
export function requestLogCutoff(input: { now: Date; keepDays: number }): string {
    const lastExpiredStart = input.now.getTime() - (input.keepDays + 1) * DAY_MS;
    return new Date(Math.floor(lastExpiredStart / DAY_MS) * DAY_MS + DAY_MS).toISOString();
}

/** Moves paths to the trash through the `tools rm` rules; a path that a rule keeps for a reason stays. */
export type TrashPaths = (paths: readonly string[]) => void;

export const trashWithRm: TrashPaths = (paths) => {
    const config = loadRmConfig();
    const caller = rmCallerFromRuntime();
    const ctx = defaultRuleContext(config, caller, process.cwd());
    const plan = planRemoval(paths, ctx);
    // `requestLog.keepDays` is the owner's answer: no rule names these folders, so without it every old day stayed.
    const allowed = plan.filter(retentionMayMove);

    if (allowed.length < plan.length) {
        log.warn(
            { kept: plan.filter((item) => !retentionMayMove(item)).map((item) => item.target.path) },
            "request log folders that an rm rule keeps stay in place"
        );
    }

    if (allowed.length === 0) {
        return;
    }

    moveToTrash(
        allowed.map((item) => ({ target: item.target, rule: "bazar-request-log-retention" })),
        { config, caller, graceMinutes: Math.max(...allowed.map((item) => graceMinutesFor(item, ctx))) }
    );
    kickDrainer(config);
};

/**
 * Moves request folders older than keepDays to the trash and deletes their index rows. The run calls it at its end.
 * The rows go by the same cutoff, independent of the folders: a day whose folder is already gone, or a root that does
 * not exist, still loses its rows, and an entry at 23:59:59.999 of an expired day goes with its day.
 */
export function pruneRequestLog(input: {
    root?: string;
    sql?: Sql | null;
    keepDays: number;
    now: Date;
    trash?: TrashPaths;
}): number {
    const root = input.root ?? requestLogRoot();
    input.sql
        ?.query<never, [string]>("DELETE FROM requests WHERE at < ?")
        .run(requestLogCutoff({ now: input.now, keepDays: input.keepDays }));
    let days: string[];

    try {
        days = readdirSync(root);
    } catch (err) {
        log.debug({ err, root }, "no request log folder yet");
        return 0;
    }

    const expired = expiredRequestDays({ days, now: input.now, keepDays: input.keepDays });

    if (expired.length > 0) {
        (input.trash ?? trashWithRm)(expired.map((day) => join(root, day)));
    }

    return expired.length;
}
