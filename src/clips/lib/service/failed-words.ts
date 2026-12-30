import { JSON_RPC_ERRORS, RPC_CANCELLED, RpcError } from "@genesiscz/utils/rpc/errors";
import { type PlainError, plainError } from "../plain-error";
import type { JobKind } from "./protocol";

/** What did not work, for a failure whose own words are no sentence for a person. */
const JOB_FAILED: Readonly<Record<JobKind, string>> = {
    "recording.open": "The moments of this recording could not be found.",
    "recording.measure": "The recording could not be looked through.",
    "recording.chat": "The chat could not be loaded.",
    "recording.read": "The words of the recording could not be read.",
    "recording.transcribe": "The recording could not be written down.",
    prepare: "The clips could not be made.",
    "clip.add": "The clip could not be added.",
    "browse.take": "What you chose could not be taken.",
    "clip.cut": "The moment could not be loaded.",
    "clip.quality": "The better picture could not be loaded.",
    "clip.movie": "The movie could not be loaded again.",
    "clip.ahead": "The seconds around the clip could not be loaded.",
    "clip.scan": "The clip could not be looked at.",
    "clip.propose": "The effects could not be chosen.",
    "clip.point": "The thing could not be followed.",
    "clip.pair": "The two clips could not be put together.",
    "clip.preview": "The preview could not be drawn.",
    "clip.export": "The movie could not be made.",
    "clip.transcribe": "The words could not be written down.",
    "clip.titles": "No title could be written.",
    "clip.notes": "No notes could be written.",
    "captions.preview": "The captions could not be drawn.",
    "audience.preview": "The hidden word could not be drawn.",
    "captions.pictures": "The pictures of the captions could not be drawn.",
    "studio.part": "This part could not be made.",
    "studio.build": "The video could not be put together.",
    "studio.write": "The script could not be written.",
    "studio.judge": "The sentences could not be read against their pages.",
    "voice.load": "The voice model could not be loaded.",
    "voice.learn": "The voice could not be made.",
    "compilation.build": "The clips could not be put together.",
    "compilation.export": "The finished video could not be made.",
    "publisher.connect": "The account could not be connected.",
    "post.start": "The clip could not be posted.",
    "post.due": "The planned post could not go out.",
};

export const jobFailed = (kind: JobKind, error: unknown): PlainError => plainError(error, JOB_FAILED[kind]);

/** The window and the service are of different versions: nothing that the person did. */
const OTHER_VERSION =
    "This window and the app behind it are of different versions. Close the window and open it again.";
/** What zod says by itself. Every other text about a param is a rule of ours, written for a person. */
const OF_ZOD = /^(?:Invalid|Unrecognized|Too (?:small|big)|Required|No matching)/u;

function wordsOfCall({ code, message }: RpcError): PlainError | null {
    if (code === JSON_RPC_ERRORS.methodNotFound) {
        return { say: OTHER_VERSION, details: message };
    }

    if (code !== JSON_RPC_ERRORS.invalidParams) {
        return null;
    }

    const rules = message
        .replace(/^[\w.]+: /u, "")
        .split("; ")
        .map((issue) => issue.replace(/^[\w.]+: /u, ""));
    const own = rules.find((rule) => !OF_ZOD.test(rule));
    return { say: own ? plainError(own).say : OTHER_VERSION, details: message };
}

/**
 * A refused call as the window gets it: `message` is a sentence for the person, and `data.details` holds the words of
 * the program when they say more.
 */
export function plainRefusal(error: unknown): unknown {
    const rpc = error instanceof RpcError ? error : null;

    if (rpc?.code === RPC_CANCELLED || (error instanceof Error && error.name === "AbortError")) {
        return error;
    }

    const { say, details } = (rpc && wordsOfCall(rpc)) ?? plainError(error);

    if (rpc && details === null) {
        return rpc;
    }

    const data = rpc?.data;
    const more = typeof data === "object" && data !== null ? data : data === undefined ? {} : { data };
    return new RpcError(rpc?.code ?? JSON_RPC_ERRORS.internal, say, details === null ? data : { ...more, details }, {
        cause: rpc?.cause ?? error,
        ...(rpc?.issue ? { issue: rpc.issue } : {}),
    });
}
