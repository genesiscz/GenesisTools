import type {
    JSONValue,
    Experimental_VideoModelV4 as VideoModelV4,
    Experimental_VideoModelV4CallOptions as VideoModelV4CallOptions,
    Experimental_VideoModelV4File as VideoModelV4File,
} from "@ai-sdk/provider";
import { SafeJSON } from "@genesiscz/utils/json";
import { APICallError } from "ai";
import { z } from "zod";

/** Nothing that costs has left: the ask could not be built, or a step before the paid request failed. */
export class NotSentError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "NotSentError";
    }
}

type VideoStatus =
    | { status: "pending" }
    | { status: "error"; error: string }
    /** `needsKey`: the address opens only with the key of the account. */
    | { status: "completed"; url: string; needsKey?: boolean; metadata?: Record<string, JSONValue> };

/** Most video services are the same two calls: send JSON and get an id, ask for the id and get an address. */
export interface RestVideo {
    provider: string;
    startUrl(modelId: string, ask: VideoModelV4CallOptions): string;
    statusUrl(id: string): string;
    headers: Record<string, string>;
    /** The JSON of the ask. An upload that the service needs first happens here; what it throws was never paid. */
    body(ask: VideoModelV4CallOptions, modelId: string): Record<string, unknown> | Promise<Record<string, unknown>>;
    idOf(answer: unknown): string;
    read(answer: unknown): VideoStatus;
    fetch?: typeof fetch;
}

const QUESTION_MS = 60_000;
/** For a file that goes in or comes out, and for the paid request: ending that one early makes a lost answer. */
export const LOAD_MS = 10 * 60_000;
const operationSchema = z.object({ id: z.string().min(1) });

const withDeadline = (ms: number, signal?: AbortSignal | null) =>
    signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

/** One request of a service with JSON in and out. A refusal keeps its status and its headers. */
export async function restJson({
    url,
    init,
    transport = fetch,
    timeoutMs = QUESTION_MS,
}: {
    url: string;
    init: RequestInit;
    transport?: typeof fetch;
    timeoutMs?: number;
}): Promise<unknown> {
    const answer = await transport(url, { ...init, signal: withDeadline(timeoutMs, init.signal) });
    const text = await answer.text();

    if (!answer.ok) {
        throw new APICallError({
            message: text.slice(0, 300) || answer.statusText,
            url,
            requestBodyValues: {},
            statusCode: answer.status,
            responseHeaders: Object.fromEntries(answer.headers.entries()),
            isRetryable: false,
        });
    }

    return SafeJSON.parse(text, { strict: true });
}

const textHeaders = (headers: Record<string, string | undefined> | undefined): Record<string, string> =>
    Object.fromEntries(
        Object.entries(headers ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined)
    );

/** A service as a video model of the AI SDK. The paid request leaves here once; who may call it stands in `media/gate.ts`. */
export function restVideoModel(service: RestVideo, modelId: string): VideoModelV4 {
    const response = () => ({ timestamp: new Date(), modelId, headers: undefined });

    return {
        specificationVersion: "v4",
        provider: service.provider,
        modelId,
        maxVideosPerCall: 1,

        async doStart(ask) {
            let body: string;

            try {
                body = SafeJSON.stringify(await service.body(ask, modelId));
            } catch (error) {
                throw error instanceof NotSentError
                    ? error
                    : new NotSentError(error instanceof Error ? error.message : String(error), { cause: error });
            }

            const headers = { "content-type": "application/json", ...textHeaders(ask.headers), ...service.headers };
            const url = service.startUrl(modelId, ask);
            const init = { method: "POST", headers, body, signal: ask.abortSignal };
            const answer = await restJson({ url, init, transport: service.fetch, timeoutMs: LOAD_MS });
            return { operation: { id: service.idOf(answer) }, warnings: [], response: response() };
        },

        async doStatus({ operation, abortSignal }) {
            const { id } = operationSchema.parse(operation);
            const { headers } = service;
            const init = { headers, signal: abortSignal };
            const asked = { url: service.statusUrl(id), init, transport: service.fetch };
            const answer = service.read(await restJson(asked));

            if (answer.status !== "completed") {
                return { ...answer, response: response() };
            }

            const { url, needsKey, metadata } = answer;
            const done = {
                status: "completed" as const,
                warnings: [],
                response: response(),
                ...(metadata ? { providerMetadata: { [service.provider]: metadata } } : {}),
            };

            if (!needsKey) {
                return { ...done, videos: [{ type: "url", url, mediaType: "video/mp4" }] };
            }

            const file = await (service.fetch ?? fetch)(url, { headers, signal: withDeadline(LOAD_MS, abortSignal) });

            if (!file.ok) {
                throw new Error(`The result could not be loaded: HTTP ${file.status}`);
            }

            const data = new Uint8Array(await file.arrayBuffer());
            return { ...done, videos: [{ type: "binary", data, mediaType: "video/mp4" }] };
        },
    };
}

/** A picture as an address: its own, or its bytes inside the text. */
export function dataUrl(file: VideoModelV4File): string {
    if (file.type === "url") {
        return file.url;
    }

    const base64 = typeof file.data === "string" ? file.data : Buffer.from(file.data).toString("base64");
    return `data:${file.mediaType};base64,${base64}`;
}

export function framesOf({ frameImages }: VideoModelV4CallOptions) {
    const frame = (type: "first_frame" | "last_frame") =>
        frameImages?.find(({ frameType }) => frameType === type)?.image;
    return { first: frame("first_frame"), last: frame("last_frame") };
}

/** The settings of the model itself. They go first into a body, so none of them can change what the person agreed to. */
export function ownOptions({ providerOptions }: Pick<VideoModelV4CallOptions, "providerOptions">, provider: string) {
    const { resolution, ...options } = providerOptions[provider] ?? {};
    return { resolution: typeof resolution === "string" ? resolution : undefined, options };
}
