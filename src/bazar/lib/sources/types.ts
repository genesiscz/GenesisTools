import type { Coverage, ListChain, ReadRequest, StepContext } from "@app/bazar/lib/pipeline/define";
import type { RawListing } from "@app/bazar/lib/types";
import type { z } from "zod";

/**
 * Capability facts. bulkProbe: one request answers "which of these ids are up". soldFlag: only then may an event
 * say "sold". absenceMeansGone: the list is authoritative (a shop category). paid: a read costs money (Apify).
 */
export interface SourceFacts {
    bulkProbe: boolean;
    descriptionInList: boolean;
    sellerInList: boolean;
    soldFlag: boolean;
    absenceMeansGone: boolean;
    postedAtReliable: boolean;
    botProtection: "none" | "soft" | "cloudflare";
    paid: boolean;
}

export interface SourcePolicy {
    robots: "allowed" | "disallowed" | "unknown";
    /** YYYY-MM-DD of the last manual robots.txt and terms check. */
    checkedAt: string;
    note: string;
}

export interface PacingConfig {
    minGapMs: number;
    jitterMs: number;
    cooldownMinutes: number;
}

export interface SweepConfig {
    /** Skip the source when its last read is younger than this. */
    everyMinutes: number;
    /** Read the whole list when the last complete read is older than this. 0 = every read is full. */
    fullEveryMinutes: number;
}

export type GoneReason =
    | "http_404"
    | "http_410"
    | "absent_in_bulk"
    | "inactive_status"
    | "redirect"
    | "not_listed"
    | "sold_flag";

export type ProbeAnswer =
    | { sourceId: string; state: "alive"; listing: RawListing | null }
    | { sourceId: string; state: "gone"; reason: GoneReason }
    | { sourceId: string; state: "unknown"; why: string };

export type SourceLifecycle = "listing" | "stock";

/** What the author writes. Typed by its own query, options and route names. */
export interface SourceDefinition<Id extends string, Query, Options, Route extends string> {
    readonly id: Id;
    readonly label: string;
    /** stock: a shop SKU. It changes availability and is delisted, never removed. */
    readonly lifecycle: SourceLifecycle;
    readonly facts: SourceFacts;
    readonly policy: SourcePolicy;
    readonly query: z.ZodType<Query>;
    readonly options: z.ZodType<Options>;
    readonly defaults: { pacing: PacingConfig; sweep: SweepConfig; options: Options };
    readonly routes: Readonly<Record<Route, ListChain<ReadRequest<Query, Options>>>>;
    readonly defaultRoute: Route;
    /** A source that cannot answer returns "unknown" for every id and says why. */
    probe(
        input: { ids: readonly string[]; controlId: string | null; options: Options },
        ctx: StepContext
    ): Promise<ProbeAnswer[]>;
    /** Full text and seller key for one listing, or its gone answer. `url`: the listing's stored url, when known. */
    detail(input: { id: string; url?: string | null; options: Options }, ctx: StepContext): Promise<ProbeAnswer>;
}

export interface SourceDefaults {
    pacing: PacingConfig;
    sweep: SweepConfig;
    options: unknown;
}

/** What the engine sees: the same members with the generics erased. Inputs arrive as unknown and are parsed here. */
export interface Source<Id extends string = string> {
    readonly id: Id;
    readonly label: string;
    readonly lifecycle: SourceLifecycle;
    readonly facts: SourceFacts;
    readonly policy: SourcePolicy;
    readonly routeNames: readonly string[];
    readonly routeKinds: Readonly<Record<string, readonly string[]>>;
    readonly defaultRoute: string;
    readonly defaults: SourceDefaults;
    /** sha256 of the parsed, key-sorted query. */
    queryKey(query: unknown): string;
    parseQuery(query: unknown): unknown;
    read(
        input: { query: unknown; options: unknown; route: string; depth: "head" | "full" },
        ctx: StepContext
    ): Promise<{ data: RawListing[]; coverage?: Partial<Coverage> }>;
    probe(
        input: { ids: readonly string[]; controlId: string | null; options: unknown },
        ctx: StepContext
    ): Promise<ProbeAnswer[]>;
    detail(input: { id: string; url?: string | null; options: unknown }, ctx: StepContext): Promise<ProbeAnswer>;
}
