import type { HttpGetRequest, PacedHttp } from "@app/bazar/lib/pipeline/define";
import { SourceBlockedError } from "@app/bazar/lib/pipeline/define";
import { type RequestRecorder, recordingTransports } from "@app/bazar/lib/pipeline/request-log";
import type { PacingConfig } from "@app/bazar/lib/sources/types";
import { FetchBlockedError, Fetcher, FetchHttpError } from "@app/fetch/lib/fetcher";
import type { FetchedPage } from "@app/fetch/lib/types";
import { abortableSleep } from "@genesiscz/utils/async";

/** Statuses that start a cooldown even when the fetcher did not call them a block. */
const COOLDOWN_STATUSES: ReadonlySet<number> = new Set([403, 429]);
/** A stored next-request time further away than this is a bug or a clock jump, never a reason to wait. */
const DEFAULT_MAX_WAIT_MS = 5 * 60_000;

/** The persisted gap and cooldown of one source. Package B keeps it in the source_state table. */
export interface PacingState {
    nextAllowedAt: string | null;
    cooldownUntil: string | null;
}

export interface PacingStore {
    get(source: string): Promise<PacingState>;
    set(source: string, patch: Partial<PacingState>): Promise<void>;
}

/** A store that lives in memory: tests, and a one-off read with nothing to persist. */
export function memoryPacingStore(initial: Record<string, PacingState> = {}): PacingStore {
    const states = new Map<string, PacingState>(Object.entries(initial));

    return {
        async get(source) {
            return { ...(states.get(source) ?? { nextAllowedAt: null, cooldownUntil: null }) };
        },
        async set(source, patch) {
            const current = states.get(source) ?? { nextAllowedAt: null, cooldownUntil: null };
            states.set(source, { ...current, ...patch });
        },
    };
}

/** The source is inside a cooldown that an earlier block started. No request was sent. */
export class SourceCooldownError extends SourceBlockedError {
    constructor(
        source: string,
        readonly until: string
    ) {
        super(source, "cooldown");
        this.name = "SourceCooldownError";
    }
}

export interface PacedHttpOptions {
    source: string;
    pacing: PacingConfig;
    store: PacingStore;
    /** Defaults to a new Fetcher, which close() then releases. */
    fetcher?: Pick<Fetcher, "get">;
    now?: () => Date;
    /** The run deadline. A wait for the gap ends on it. */
    signal?: AbortSignal;
    /** 0..1, for the jitter. Tests pass a constant. */
    random?: () => number;
    maxWaitMs?: number;
    /** Records every wire request in full, and every request this layer refuses before the network. */
    recorder?: RequestRecorder;
    runId?: number | null;
    /** Per-request timeout handed to Fetcher (its own default is used when absent). */
    timeoutMs?: number;
}

export interface PacedHttpHandle extends PacedHttp {
    close(): Promise<void>;
}

function blockReason(error: unknown): string | null {
    if (error instanceof FetchBlockedError) {
        const last = error.attempts.at(-1);
        return last ? `${last.verdict.signal} (${last.verdict.vendor})` : "blocked";
    }

    if (error instanceof FetchHttpError && COOLDOWN_STATUSES.has(error.status)) {
        return `HTTP ${error.status}`;
    }

    return null;
}

/**
 * Fetcher behind one source's persisted gap and cooldown. Requests run one at a time in call order. Each waits until
 * the stored next-allowed time, then moves it forward by the gap plus jitter. A 403, a 429, a FetchBlockedError or a
 * challenge starts a cooldown and throws SourceBlockedError; during a cooldown no request is sent at all.
 * Non-2xx answers other than those pass through as FetchHttpError, so a source can read a 404 or a 410 as "gone".
 */
export function createPacedHttp(options: PacedHttpOptions): PacedHttpHandle {
    const { source, pacing, store, signal } = options;
    const runId = options.runId ?? null;
    const fetcher =
        options.fetcher ??
        new Fetcher(
            options.recorder ? { transports: recordingTransports({ source, runId, recorder: options.recorder }) } : {}
        );
    const ownsFetcher = options.fetcher === undefined;
    const now = options.now ?? (() => new Date());
    const random = options.random ?? Math.random;
    const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    let queue: Promise<unknown> = Promise.resolve();

    async function startCooldown(reason: string): Promise<never> {
        const until = new Date(now().getTime() + pacing.cooldownMinutes * 60_000).toISOString();
        await store.set(source, { cooldownUntil: until });
        throw new SourceBlockedError(source, reason);
    }

    function refused(request: HttpGetRequest, note: string): void {
        options.recorder?.record({
            at: now().toISOString(),
            source,
            runId,
            transport: null,
            sent: false,
            request: {
                url: request.url,
                method: request.method ?? "GET",
                headers: request.headers ?? {},
                timeoutMs: options.timeoutMs ?? null,
            },
            response: null,
            error: null,
            durationMs: 0,
            note,
        });
    }

    async function one(request: HttpGetRequest): Promise<FetchedPage> {
        if (request.method === "POST") {
            refused(request, "POST is not supported");
            throw new Error(`${source}: POST is not supported, because Fetcher only sends GET`);
        }

        const state = await store.get(source);
        const startMs = now().getTime();

        if (state.cooldownUntil && Date.parse(state.cooldownUntil) > startMs) {
            refused(request, `cooldown until ${state.cooldownUntil}`);
            throw new SourceCooldownError(source, state.cooldownUntil);
        }

        const waitMs = state.nextAllowedAt ? Date.parse(state.nextAllowedAt) - startMs : 0;

        if (waitMs > maxWaitMs) {
            refused(request, `next request allowed in ${Math.round(waitMs / 1000)} s, past the wait limit`);
            throw new Error(
                `${source}: the next request is allowed in ${Math.round(waitMs / 1000)} s, past the wait limit`
            );
        }

        if (waitMs > 0) {
            await abortableSleep(waitMs, signal);
        }

        signal?.throwIfAborted();
        const gapMs = pacing.minGapMs + Math.round(random() * pacing.jitterMs);
        await store.set(source, { nextAllowedAt: new Date(now().getTime() + gapMs).toISOString() });

        try {
            return await fetcher.get({
                url: request.url,
                transport: request.transport ?? "plain",
                headers: request.headers,
                maxBytes: request.maxBytes,
                timeoutMs: options.timeoutMs,
                signal,
            });
        } catch (error) {
            const reason = blockReason(error);

            if (reason) {
                return startCooldown(reason);
            }

            throw error;
        }
    }

    return {
        get(request) {
            const run = queue.then(() => one(request));
            // The queue only orders the requests; each caller gets its own result or error from `run`.
            queue = run.then(
                () => undefined,
                () => undefined
            );
            return run;
        },
        async close() {
            if (ownsFetcher && fetcher instanceof Fetcher) {
                await fetcher.close();
            }
        },
    };
}
