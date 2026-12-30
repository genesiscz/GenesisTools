import type { Experimental_VideoModelV4, JSONValue } from "@ai-sdk/provider";
import type { NativeSessionReader } from "@genesiscz/utils/agent-sessions/types";
import type { HarnessDriver } from "@genesiscz/utils/harness/types";
import type { EmbeddingModel, ImageModel, LanguageModel, SpeechModel, TranscriptionModel } from "ai";
import type { MediaAsk, MediaOffer } from "../catalog/media/types";
import type { CatalogEntry } from "../catalog/types";
import type { AccountEntry } from "../config/schema";
import type { MediaOrder } from "../media/order";
import type { AccountFeatures } from "./account-features";
import type { Capability, ProviderKind } from "./capabilities";

/**
 * A provider plugin is the extension point of the AI layer: adding a provider is
 * one folder plus one registry line, with no core edits.
 */

export type { Capability, ProviderKind } from "./capabilities";

export interface CredentialSpec {
    /** Fields this provider needs from `account.credentials`. */
    fields: ReadonlyArray<"apiKey" | "accessToken" | "refreshToken" | "authFile" | "dataDir">;
    /**
     * Environment variables this provider is willing to read, in order, WHEN the
     * account opts in via `useEnvApiKey`. Naming them here (rather than letting an
     * SDK read its own default) is what makes env resolution auditable.
     */
    envKeys: readonly string[];
    /** Fields without which the provider cannot work at all. */
    required?: ReadonlyArray<"apiKey" | "accessToken" | "authFile" | "dataDir">;
}

export interface BindContext {
    account: AccountEntry;
    fetch?: typeof fetch;
    /**
     * This call is a DIAGNOSIS, not real use: read credentials, never rotate them.
     *
     * A subscription refresh token is single-use and its replacement only
     * survives if the config write lands, which is exactly what a worktree build
     * has guarded. A probe that refreshed would therefore spend the user's grant
     * with nowhere to persist the new one, silently bricking the account.
     *
     * Set by every diagnostic caller (`doctor`, `account test`) on the context
     * they already build, so a plugin honours it once and every future probe
     * inherits the guarantee. `health()` is always a probe and need not be told.
     */
    probe?: boolean;
}

/**
 * A bound provider. Shaped as a superset of the ai-sdk provider interface so
 * cloud plugins are thin wrappers, while local and native providers implement
 * the same optional methods by hand.
 */
export interface ProviderBinding {
    readonly accountId: string;
    readonly providerId: string;
    /** True when calls spend metered money rather than a subscription. */
    readonly billed: boolean;
    readonly systemPromptPrefix?: string;
    language(modelId: string): LanguageModel;
    embedding?(modelId: string): EmbeddingModel;
    transcription?(modelId: string): TranscriptionModel;
    speech?(modelId: string): SpeechModel;
    image?(modelId: string): ImageModel;
    /** The SDK's own type; "ai" does not export its VideoModel by name. Only `media/makers.ts` starts one. */
    video?(modelId: string): Experimental_VideoModelV4;
    /** Local runtimes hold native handles; task facades call this in a finally. */
    dispose?(): void;
}

export type FailureCode = "refused" | "empty" | "busy" | "auth" | "bad-ask" | "gone" | "failed";
export interface MediaFailure {
    code: FailureCode;
    /** One sentence for the person. */
    text: string;
    /** For "busy": when the same account may be asked again. */
    retryAt?: string;
    /**
     * What the service keeps for this failure; "all": the price of the list. Absent: it did not say, so an order that it
     * had taken holds its most.
     */
    chargedUsd?: number | "all";
}

/** What the video interface of the AI SDK leaves out. A nested member, like "accounts", so no caller of a capability changes. */
export interface MediaFeatures {
    /** Its rows: catalog/media/<provider>.ts. The rows are data under the catalog, the plugin only names them. */
    readonly offers: readonly MediaOffer[];
    /**
     * After a lost answer. "same-key": send again with the same key, for as many hours as the service remembers it,
     * counted from the FIRST time that it was sent. "search": look into the service's own list. "ask": a person looks.
     */
    readonly repeat: { how: "same-key"; hours: number } | { how: "search" } | { how: "ask" };
    /** For a model of this Mac whose files have to be loaded first. Nothing loads them by itself. */
    readonly download?: {
        present(): boolean;
        load(input: {
            signal?: AbortSignal;
            onFile?: (file: { path: string }, place: number, of: number) => void;
            /** How far it is, when the runtime can tell. */
            onBytes?: (done: number, total: number) => void;
        }): Promise<void>;
    };
    /** Null: the answer was lost, or it is no answer that proves that nothing runs. */
    explain?(error: unknown): MediaFailure | null;
    /**
     * For a service that wants a picture at an address: puts it there and answers the address. It costs nothing. The order
     * keeps the address, so the paid request is the same one in every process.
     */
    upload?(input: { bytes: Uint8Array; mediaType: string; context: BindContext }): Promise<string>;
    /** The operation of a lost start. Null is "not found", never "not there". */
    find?(input: { order: MediaOrder; context: BindContext }): Promise<JSONValue | null>;
    /** The real cost, from the metadata of the result. */
    billed?(metadata: unknown): number | null;
    /** A price from the service itself, for credits that no list names. It never bills. */
    quote?(input: {
        ask: MediaAsk;
        model: string;
        context: BindContext;
    }): Promise<{ usd: number | null; credits: number | null }>;
}

export interface HealthReport {
    ok: boolean;
    detail: string;
}

export interface ProviderPlugin {
    readonly id: string;
    readonly kind: ProviderKind;
    readonly capabilities: ReadonlySet<Capability>;
    readonly credential: CredentialSpec;
    bind(ctx: BindContext): Promise<ProviderBinding>;
    health?(ctx: BindContext): Promise<HealthReport>;
    /**
     * The models this account serves right now, for a model picker. A plugin without a live
     * listing leaves it out and the picker answers from the static catalog. `bind` never calls
     * it, so binding an account stays free of network requests; an implementation may cache
     * its answer per account id.
     */
    listModels?(ctx: BindContext): Promise<CatalogEntry[]>;
    /**
     * Account lifecycle and quota features: login, logout, home discovery, usage
     * polling, transcript scope. Absent on api-key, local and gateway plugins.
     *
     * Deliberately a member rather than a new `Capability`: `Capability` is what
     * `TASK_CAPABILITY` switches on to pick a plugin for a call, so an
     * `"accounts"` member there would force every `pluginsByCapability` caller to
     * exclude it. A nested member has no blast radius.
     */
    readonly accounts?: AccountFeatures;
    /** Native transcript discovery/reading/import, independent of account authentication. */
    readonly codingAgent?: NativeSessionReader<string>;
    /**
     * The coding-agent driver: identity plus one lazy slot per part (locate, turnState, launch, hooks, ...), each a
     * loader or a note that says why the part is not here. Present exactly on the plugins that have `codingAgent`;
     * the provider registry is the one registry of harnesses (`.claude/plans/2026-10-30-PlugenizeHarnesses.md`).
     */
    readonly harness?: HarnessDriver;
    /** Videos, pictures and voices that are made to order: the rows of this provider and what a lost answer means here. */
    readonly media?: MediaFeatures;
}
