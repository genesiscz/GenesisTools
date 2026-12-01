import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Sql } from "@app/bazar/lib/store/db";
import { PLAIN_HEADERS, TRANSPORTS, type TransportOptions } from "@app/fetch/lib/transports";
import type { HttpTransport, TransportName, TransportRequest, TransportResponse } from "@app/fetch/lib/types";
import { compressBytes, decompressBytes } from "@genesiscz/utils/compress";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { toolDataDir } from "@genesiscz/utils/storage/root";

const log = logger.child({ component: "bazar:http" });
const DAY_MS = 86_400_000;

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
    request: { url: string; method: "GET"; headers: Record<string, string>; timeoutMs: number | null };
    response: { status: number; headers: Record<string, string>; body: string } | null;
    error: { name: string; message: string } | null;
    durationMs: number;
    note: string | null;
}

/** Records one request. It never throws: a failed write is logged and the fetch goes on. */
export interface RequestRecorder {
    record(entry: RequestLogEntry): void;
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

/**
 * Writes each entry as a compressed JSON file under requests/<day>/, adds an index row to bazar.db when a writer
 * handle is given (a read-only command passes none), and puts one line in the day log so rg finds it there too.
 */
export function createRequestRecorder(input: { root?: string; sql?: Sql | null; enabled?: boolean }): RequestRecorder {
    const root = input.root ?? requestLogRoot();
    let seq = 0;

    return {
        record(entry) {
            const bytes = entry.response?.body.length ?? 0;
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
                seq++;
                const dir = join(root, dayOf(entry.at));
                const stamp = entry.at.slice(11, 23).replace(/[:.]/g, "");
                const file = join(
                    dir,
                    `${stamp}-${process.pid}-${seq}-${entry.source}-${entry.transport ?? "refused"}.json.zst`
                );
                mkdirSync(dir, { recursive: true });
                writeFileSync(file, compressBytes(SafeJSON.stringify(entry, { strict: true })));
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

/** Deletes request folders older than keepDays and their index rows. The run calls it at its end. */
export function pruneRequestLog(input: { root?: string; sql?: Sql | null; keepDays: number; now: Date }): number {
    const root = input.root ?? requestLogRoot();
    let days: string[];

    try {
        days = readdirSync(root);
    } catch (err) {
        log.debug({ err, root }, "no request log folder yet");
        return 0;
    }

    const expired = expiredRequestDays({ days, now: input.now, keepDays: input.keepDays });

    for (const day of expired) {
        rmSync(join(root, day), { recursive: true, force: true });
        input.sql?.query<never, [string]>("DELETE FROM requests WHERE at < ?").run(`${day}T23:59:59.999Z`);
    }

    return expired.length;
}
