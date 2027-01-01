import type {
    ImageModelV4,
    Experimental_VideoModelV4 as VideoModelV4,
    Experimental_VideoModelV4VideoData as VideoModelV4VideoData,
} from "@ai-sdk/provider";
import { detectMediaType } from "@ai-sdk/provider-utils";
import type { FileRef, MediaAsk } from "@genesiscz/utils/ai/catalog/media/types";
import type { FailureCode, MediaFailure, MediaFeatures } from "@genesiscz/utils/ai/providers/plugin-types";
import { NotSentError } from "@genesiscz/utils/ai/providers/rest-video-model";
import type { SpeechRequest, TTSOptions, TTSResult } from "@genesiscz/utils/ai/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { APICallError, experimental_getVideoStatus, experimental_startVideo, generateImage, RetryError } from "ai";
import type { Maker, Piece, Started } from "./drive";
import type { MediaOrder } from "./order";

/** The three makers. Each sends its paid request once, with the key of the order. */

const FAILURES: Record<number, FailureCode> = {
    400: "bad-ask",
    401: "auth",
    402: "empty",
    403: "auth",
    404: "bad-ask",
    413: "bad-ask",
    422: "bad-ask",
    429: "busy",
};
/** The connection was never made, so nothing was sent. A connection that broke later proves nothing. */
const NOT_SENT: ReadonlySet<string> = new Set(["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

function causesOf(error: unknown): unknown[] {
    const chain: unknown[] = [];

    for (let at = error; at !== undefined && at !== null && chain.length < 5; ) {
        chain.push(at);
        at = RetryError.isInstance(at) ? at.lastError : at instanceof Error ? at.cause : undefined;
    }

    return chain;
}

/** "Retry-After" in seconds or as a date. */
function retryAtOf(headers: Record<string, string> | undefined): string | undefined {
    const value = headers?.["retry-after"];
    const at =
        value === undefined ? Number.NaN : /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
    return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}

/** What a failed request says about money. Only an answer that names a fault of the ask proves that nothing runs. */
export function startFailure(error: unknown): MediaFailure | null {
    const causes = causesOf(error);

    if (causes.some((cause) => cause instanceof Error && "code" in cause && NOT_SENT.has(String(cause.code)))) {
        return { code: "busy", text: "The service could not be reached, and nothing was sent." };
    }

    const answer = causes.find((cause) => APICallError.isInstance(cause));
    const code = FAILURES[answer?.statusCode ?? 0];

    if (!answer || !code) {
        const unsent = causes.find((cause) => cause instanceof NotSentError);
        // A connection that broke or a service that stumbled before the paid request: the same order can go again.
        const passing = answer !== undefined || causes.some((cause) => cause instanceof Error && "code" in cause);
        return unsent ? { code: passing ? "busy" : "bad-ask", text: unsent.message } : null;
    }

    const said = answer.message.trim().slice(0, 200);
    const text = `The service refused the order (HTTP ${answer.statusCode}${said ? `: ${said}` : ""}).`;
    return { code, text, retryAt: code === "busy" ? retryAtOf(answer.responseHeaders) : undefined };
}

function notStarted(error: unknown, features: MediaFeatures | undefined): Started {
    const failure = features?.explain?.(error) ?? startFailure(error);

    return failure
        ? { is: "failed", failure }
        : { is: "unknown", text: `No clear answer came, so it may have been paid: ${String(error).slice(0, 200)}` };
}

interface FromModel<M> {
    model: M;
    features?: MediaFeatures;
    readFile(file: FileRef): Uint8Array;
}

type Picture = Uint8Array | undefined;

/** Sends with the pictures of the ask, read before anything leaves: a file that is gone or changed is no lost answer. */
async function withPictures(
    { firstFrame, lastFrame, references }: MediaAsk,
    readFile: (file: FileRef) => Uint8Array,
    send: (pictures: { first: Picture; last: Picture; references: Uint8Array[] }) => Promise<Started>
): Promise<Started> {
    let pictures: Parameters<typeof send>[0];

    try {
        pictures = {
            first: firstFrame && readFile(firstFrame),
            last: lastFrame && readFile(lastFrame),
            references: (references ?? []).map(readFile),
        };
    } catch (error) {
        return {
            is: "failed",
            failure: { code: "bad-ask", text: error instanceof Error ? error.message : String(error) },
        };
    }

    return send(pictures);
}

function dataOf(video: VideoModelV4VideoData): Piece["data"] {
    switch (video.type) {
        case "url":
            return { url: video.url };
        case "base64":
            return { bytes: Buffer.from(video.data, "base64") };
        case "binary":
            return { bytes: video.data };
    }
}

/** 🛑 The SDK sends a paid start up to three times after a 5xx, and each can be a bill. */
const ONCE = 0;
const ratioOf = (aspect: string | undefined) => aspect as `${number}:${number}` | undefined;
/** A service counts whole seconds, and the quote does too. */
const secondsOf = ({ seconds }: MediaAsk) => (seconds === undefined ? undefined : Math.ceil(seconds));

/** What the service says that it charged. A surprise in its metadata must not lose a part that is paid and here. */
function chargeOf(features: MediaFeatures | undefined, metadata: unknown): number | null {
    try {
        const usd = features?.billed?.(metadata) ?? null;
        // A charge below 0 would give the limit room that nobody has paid for.
        return usd !== null && usd >= 0 ? usd : null;
    } catch (error) {
        logger.warn({ error }, "media: the charge in the metadata of the service could not be read");
        return null;
    }
}

/** A fault before the paid request: whatever it was, nothing was paid. */
function unsentFailure(error: unknown): MediaFailure {
    const text = error instanceof Error ? error.message : String(error);
    return startFailure(new NotSentError(text, { cause: error })) ?? { code: "failed", text };
}

const picturesOf = ({ firstFrame, lastFrame, references }: MediaAsk): FileRef[] =>
    [firstFrame, lastFrame, ...(references ?? [])].filter((file) => file !== undefined);

/** Every picture that has no address yet gets one. One that has it keeps it, also when an earlier process put it there. */
async function uploaded(
    { ask, uploads }: MediaOrder,
    readFile: (file: FileRef) => Uint8Array,
    upload: UploadPicture
): Promise<{ uploads: MediaOrder["uploads"] } | { failure: MediaFailure }> {
    const all = { ...uploads };

    try {
        for (const file of picturesOf(ask).filter(({ sha }) => !(sha in uploads))) {
            const bytes = readFile(file);
            const mediaType = detectMediaType({ data: bytes, topLevelType: "image" }) ?? "image/png";
            all[file.sha] ??= await upload(bytes, mediaType);
        }
    } catch (error) {
        return { failure: unsentFailure(error) };
    }

    return { uploads: Object.keys(all).length === Object.keys(uploads).length ? uploads : all };
}

export type UploadPicture = (bytes: Uint8Array, mediaType: string) => Promise<string>;

/** Every video model of every provider, through the interface of the AI SDK. */
export function videoMaker({
    model,
    features,
    readFile,
    upload,
}: FromModel<VideoModelV4> & {
    /** Only for a service that wants a picture at an address. */
    upload?: UploadPicture;
}): Maker {
    if (!model.doStart || !model.doStatus) {
        throw new Error(`${model.provider} cannot be asked for its result later, so a crash would lose what was paid`);
    }

    return {
        ...(upload ? { prepare: (order: MediaOrder) => uploaded(order, readFile, upload) } : {}),
        start: ({ order: { ask, key, provider, uploads } }) =>
            withPictures(ask, readFile, async (pictures) => {
                const at = (file: FileRef | undefined, bytes: Picture) => (file && uploads[file.sha]) ?? bytes;
                const first = at(ask.firstFrame, pictures.first);
                const last = at(ask.lastFrame, pictures.last);
                const references = pictures.references.map(
                    (bytes, index) => at(ask.references?.[index], bytes) ?? bytes
                );
                const options = { ...ask.options, ...(ask.size ? { resolution: ask.size } : {}) };

                try {
                    const { operation } = await experimental_startVideo({
                        model,
                        prompt: ask.prompt,
                        aspectRatio: ratioOf(ask.aspect),
                        duration: secondsOf(ask),
                        seed: ask.seed,
                        generateAudio: ask.sound,
                        frameImages: [
                            ...(first ? [{ image: first, frameType: "first_frame" as const }] : []),
                            ...(last ? [{ image: last, frameType: "last_frame" as const }] : []),
                        ],
                        inputReferences: references,
                        providerOptions: { [provider]: options },
                        headers: { "idempotency-key": key },
                        maxRetries: ONCE,
                    });
                    // Stored as JSON before it is checked, so an odd value never loses the name of a paid job.
                    const plain = SafeJSON.parse(SafeJSON.stringify(operation), { strict: true });
                    return { is: "running", operation: plain };
                } catch (error) {
                    return notStarted(error, features);
                }
            }),

        async check(order, signal) {
            const answer = await experimental_getVideoStatus(model, {
                operation: order.operation ?? {},
                abortSignal: signal,
            });

            if (answer.status === "pending") {
                return { is: "running" };
            }

            if (answer.status === "error") {
                const failure = features?.explain?.(answer.error) ?? { code: "failed", text: answer.error };
                return { is: "failed", failure };
            }

            const [video] = answer.videos;

            if (!video) {
                return { is: "failed", failure: { code: "failed", text: "The service is done and gave no video." } };
            }

            const seconds = secondsOf(order.ask) ?? null;
            const usd = chargeOf(features, answer.providerMetadata);
            return { is: "landed", piece: { data: dataOf(video), mediaType: video.mediaType, seconds, usd } };
        },
    };
}

/** One picture. The SDK can only wait for it, so a crash in between ends as "unsure" and never as a second request. */
export function imageMaker({ model, features, readFile }: FromModel<ImageModelV4>): Maker {
    return {
        start: ({ order: { ask, key, provider } }) =>
            withPictures(ask, readFile, async ({ first, references }) => {
                const images = [first, ...references].filter((image) => image !== undefined);
                const pixels = /^\d+x\d+$/.test(ask.size ?? "") ? (ask.size as `${number}x${number}`) : undefined;
                const options = { ...ask.options, ...(ask.size && !pixels ? { resolution: ask.size } : {}) };
                let made: Awaited<ReturnType<typeof generateImage>>;

                try {
                    made = await generateImage({
                        model,
                        prompt: images.length > 0 ? { text: ask.prompt, images } : ask.prompt,
                        n: 1,
                        aspectRatio: ratioOf(ask.aspect),
                        size: pixels,
                        seed: ask.seed,
                        providerOptions: { [provider]: options },
                        headers: { "idempotency-key": key },
                        maxRetries: ONCE,
                    });
                } catch (error) {
                    return notStarted(error, features);
                }

                const { image, providerMetadata } = made;
                const usd = chargeOf(features, providerMetadata);
                const { uint8Array: bytes, mediaType } = image;
                return { is: "landed", piece: { data: { bytes }, mediaType, seconds: null, usd } };
            }),
    };
}

export interface SpeechParts {
    synthesize(text: string, options: TTSOptions): Promise<TTSResult>;
    /** Null: it could not be measured. A paid sound is kept all the same. */
    measure(audio: Uint8Array, mediaType: string): Promise<number | null>;
    features?: MediaFeatures;
}

/** One sentence, one sound. A fault stays a fault and never becomes another speaker. */
export function speechMaker({ synthesize, measure, features }: SpeechParts): Maker {
    return {
        async start({ order: { ask, costs } }) {
            const { voice, language } = ask;
            let result: TTSResult;
            let credits: number | undefined;
            const onRequest = (request: SpeechRequest) => {
                credits = request.credits;
            };

            try {
                result = await synthesize(ask.prompt, { voice, language, words: true, tries: 1, onRequest });
            } catch (error) {
                if (costs === "free") {
                    const text = error instanceof Error ? error.message : String(error);
                    return { is: "failed", failure: { code: "failed", text } };
                }

                return notStarted(error, features);
            }

            const { audio, contentType, words } = result;
            const seconds = await measure(audio, contentType);
            return { is: "landed", piece: { data: { bytes: audio }, mediaType: contentType, seconds, words, credits } };
        },
    };
}
