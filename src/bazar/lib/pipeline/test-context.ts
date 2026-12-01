import type { Logger, StepContext } from "@app/bazar/lib/pipeline/define";
import { createPacedHttp, memoryPacingStore, type PacingStore } from "@app/bazar/lib/pipeline/pacing";
import type { PacingConfig } from "@app/bazar/lib/sources/types";
import { FetchBlockedError, type Fetcher, FetchHttpError } from "@app/fetch/lib/fetcher";

/** Test-only helpers: a fetcher that answers from a function, and a StepContext around it. */

export interface FakeResponse {
    status?: number;
    body: string;
    headers?: Record<string, string>;
}

export type Responder = (url: URL) => FakeResponse | null;

export interface FakeFetcher extends Pick<Fetcher, "get"> {
    readonly urls: string[];
}

/** Answers like Fetcher: a 403 or 429 throws FetchBlockedError, another non-2xx throws FetchHttpError. */
export function fakeFetcher(responder: Responder): FakeFetcher {
    const urls: string[] = [];

    return {
        urls,
        async get(options) {
            urls.push(options.url);
            const answer = responder(new URL(options.url)) ?? { status: 404, body: "not in the fixture" };
            const status = answer.status ?? 200;
            const page = {
                url: options.url,
                status,
                headers: answer.headers ?? {},
                body: answer.body,
                transport: "plain" as const,
            };

            if (status === 403 || status === 429) {
                throw new FetchBlockedError(options.url, [
                    {
                        transport: "plain",
                        status,
                        verdict: { vendor: "test", signal: `HTTP ${status}`, challenge: false },
                    },
                ]);
            }

            if (status < 200 || status >= 300) {
                throw new FetchHttpError(options.url, status, "plain");
            }

            return page;
        },
    };
}

export const silentLogger: Logger = {
    debug() {},
    info() {},
    warn() {},
};

export const NO_GAP: PacingConfig = { minGapMs: 0, jitterMs: 0, cooldownMinutes: 60 };

export interface TestContext extends StepContext {
    readonly urls: string[];
    readonly store: PacingStore;
}

export function testContext(input: { source: string; responder: Responder; now?: Date }): TestContext {
    const fetcher = fakeFetcher(input.responder);
    const store = memoryPacingStore();
    const fixed = input.now;
    const now = () => (fixed ? new Date(fixed) : new Date());

    return {
        source: input.source,
        http: createPacedHttp({ source: input.source, pacing: NO_GAP, store, fetcher, now }),
        now,
        signal: new AbortController().signal,
        log: silentLogger,
        urls: fetcher.urls,
        store,
    };
}
