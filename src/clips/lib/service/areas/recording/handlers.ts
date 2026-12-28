import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { NearLooks } from "../../../recording-near";
import { type KnownVod, recordingWords } from "../../../recording-words";
import type { levelsOf } from "../../../snap-range";
import type { Changed, clipsApi } from "../../protocol";

/** What stands out in a recording, and a close look at one part of it. */
export function recordingHandlers({
    vodOf,
    changed,
    hear,
}: {
    /** Throws an error that names the recording when nothing is known about it. */
    vodOf: (vodId: string) => KnownVod;
    changed: (change: Changed) => void;
    hear: typeof levelsOf;
}): Pick<RpcHandlers<typeof clipsApi, object>, "recording.words" | "recording.near"> {
    const looks = new NearLooks(hear, (id) => changed({ what: "recording", id }));
    return {
        "recording.words": ({ vodId }) => recordingWords(vodOf(vodId)),
        "recording.near": ({ vodId, ...part }) => looks.look(vodOf(vodId), part),
    };
}
