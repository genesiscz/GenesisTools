import type { RawListing } from "@app/bazar/lib/types";
import type { FetchedPage, TransportChoice } from "@app/fetch/lib/types";

export type ReadDepth = "head" | "full";

export interface Coverage {
    /** true: the step saw every row the request covers. false: it knows it did not. null: it cannot tell. */
    complete: boolean | null;
    totalReported: number | null;
    rows: number;
    requests: number;
    /** Rows a step refused, by reason. Above maxSkipShare the read becomes schema_changed. */
    skipped: Record<string, number>;
    /**
     * Rows the chain looked at before any dedupe, refused ones included, when a step counts them. The refused share is
     * skipped divided by this, so both numbers come from the same rows. Absent: refused plus listed rows stands in.
     */
    examined?: number;
}

export interface StepOutput<Out> {
    data: Out;
    coverage?: Partial<Coverage>;
    /** Source ids of refused rows that could still be read: present on the page, so never absent. Not stored. */
    refusedIds?: string[];
}

export interface HttpGetRequest {
    url: string;
    headers?: Record<string, string>;
    transport?: TransportChoice;
    maxBytes?: number;
    method?: "GET" | "POST";
    body?: string;
}

/** Fetcher behind the source's persisted gap and cooldown. Throws SourceBlockedError on 403, 429 or a challenge. */
export interface PacedHttp {
    get(request: HttpGetRequest): Promise<FetchedPage>;
}

export interface Logger {
    debug(message: string, data?: Record<string, unknown>): void;
    info(message: string, data?: Record<string, unknown>): void;
    warn(message: string, data?: Record<string, unknown>): void;
}

export interface StepContext {
    readonly source: string;
    readonly http: PacedHttp;
    readonly now: () => Date;
    /** The run deadline. Every wait ends on it. */
    readonly signal: AbortSignal;
    readonly log: Logger;
}

export type StepRun<In, Out> = (input: In, ctx: StepContext) => Promise<StepOutput<Out>>;

/** One link of a chain. `run` is a property, so TypeScript checks In contravariantly. */
export interface Step<In, Out> {
    readonly kind: string;
    readonly run: StepRun<In, Out>;
}

export interface SourceTypeMeta<Kind extends string> {
    readonly kind: Kind;
    readonly describe: string;
}

type StepStamp = <In, Out>(run: StepRun<In, Out>) => Step<In, Out>;

/**
 * Declares a reusable step kind. `build` gets a stamp that puts the kind on each step it makes and returns the
 * factory. The factory keeps its own generics, so a type whose output depends on its options stays typed.
 */
export function defineSourceType<Kind extends string, Make extends (...args: never[]) => Step<never, unknown>>(
    meta: SourceTypeMeta<Kind>,
    build: (step: StepStamp) => Make
): Make & SourceTypeMeta<Kind> {
    const stamp: StepStamp = (run) => ({ kind: meta.kind, run });
    return Object.assign(build(stamp), meta);
}

/** A source-local transform (query to URLs, product to offers) that is not worth a named type. */
export function mapStep<In, Out>(kind: string, fn: (input: In) => Out): Step<In, Out> {
    return { kind, run: async (input) => ({ data: fn(input) }) };
}

export interface Skip {
    skip: string;
    /** The row exists but cannot be listed: a read that skipped it must not count as complete, or it reads as absent. */
    blocksComplete?: boolean;
}

/** Never drops a row silently: a refused row returns its reason, and the reason is counted in Coverage.skipped. */
export type Normalizer<Row> = (row: Row, observedAt: Date) => RawListing | Skip;

export interface ListChain<In> {
    readonly kinds: readonly string[];
    readonly run: StepRun<In, RawListing[]>;
}

export interface Chain<In, Out> {
    readonly kinds: readonly string[];
    readonly run: StepRun<In, Out>;
    to<Next>(step: Step<Out, Next>): Chain<In, Next>;
    /** The last link. Only a chain that ends in a list of rows can be normalized. */
    normalize<Row>(this: Chain<In, readonly Row[]>, fn: Normalizer<Row>): ListChain<In>;
}

export interface ReadRequest<Query, Options> {
    query: Query;
    options: Options;
    depth: ReadDepth;
}

export function emptyCoverage(): Coverage {
    return { complete: null, totalReported: null, rows: 0, requests: 0, skipped: {} };
}

/** "Worst wins": false when any step says false, true when one says true and none false, else null. */
export function mergeCoverage(acc: Coverage, next: Partial<Coverage> | undefined, rows: number): Coverage {
    const merged: Coverage = { ...acc, skipped: { ...acc.skipped }, rows };

    if (!next) {
        return merged;
    }

    if (next.complete === false || acc.complete === false) {
        merged.complete = false;
    } else if (next.complete === true || acc.complete === true) {
        merged.complete = true;
    }

    if (next.totalReported !== undefined && next.totalReported !== null) {
        merged.totalReported = next.totalReported;
    }

    merged.requests = acc.requests + (next.requests ?? 0);

    if (next.examined !== undefined) {
        merged.examined = Math.max(acc.examined ?? 0, next.examined);
    }

    for (const [reason, count] of Object.entries(next.skipped ?? {})) {
        merged.skipped[reason] = (merged.skipped[reason] ?? 0) + count;
    }

    return merged;
}

function rowCount(data: unknown): number {
    return Array.isArray(data) ? data.length : 1;
}

function isSkip(value: RawListing | Skip): value is Skip {
    return "skip" in value;
}

function makeChain<In, Out>(kinds: readonly string[], run: StepRun<In, Out>): Chain<In, Out> {
    return {
        kinds,
        run,
        to<Next>(step: Step<Out, Next>): Chain<In, Next> {
            return makeChain<In, Next>([...kinds, step.kind], async (input, ctx) => {
                const first = await run(input, ctx);
                const second = await step.run(first.data, ctx);
                const base = mergeCoverage(emptyCoverage(), first.coverage, rowCount(first.data));
                return {
                    data: second.data,
                    coverage: mergeCoverage(base, second.coverage, rowCount(second.data)),
                    refusedIds: [...(first.refusedIds ?? []), ...(second.refusedIds ?? [])],
                };
            });
        },
        normalize<Row>(this: Chain<In, readonly Row[]>, fn: Normalizer<Row>): ListChain<In> {
            const upstream = this.run;
            return {
                kinds: [...kinds, "normalize"],
                run: async (input, ctx) => {
                    const result = await upstream(input, ctx);
                    const observedAt = ctx.now();
                    const listings: RawListing[] = [];
                    const skipped: Record<string, number> = {};
                    let blocking = false;

                    for (const row of result.data) {
                        const mapped = fn(row, observedAt);

                        if (isSkip(mapped)) {
                            skipped[mapped.skip] = (skipped[mapped.skip] ?? 0) + 1;
                            blocking ||= mapped.blocksComplete === true;
                        } else {
                            listings.push(mapped);
                        }
                    }

                    const base = mergeCoverage(emptyCoverage(), result.coverage, result.data.length);
                    const extra: Partial<Coverage> = blocking ? { skipped, complete: false } : { skipped };
                    return {
                        data: listings,
                        coverage: mergeCoverage(base, extra, listings.length),
                        refusedIds: result.refusedIds,
                    };
                },
            };
        },
    };
}

export function pipe<In, Out>(first: Step<In, Out>): Chain<In, Out> {
    return makeChain<In, Out>([first.kind], first.run);
}

/** A 403, 429 or a challenge page. runRead turns it into a FailedRead and starts the cooldown. */
export class SourceBlockedError extends Error {
    constructor(
        readonly source: string,
        readonly reason: string
    ) {
        super(`${source} blocked: ${reason}`);
        this.name = "SourceBlockedError";
    }
}

/** The envelope failed its schema, or page 1 had zero rows and no page marker. */
export class SourceSchemaError extends Error {
    constructor(
        readonly source: string,
        readonly reason: string
    ) {
        super(`${source} schema changed: ${reason}`);
        this.name = "SourceSchemaError";
    }
}
