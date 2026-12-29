import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { readMoments, tryWord } from "../../../moment-page";
import { chooseReason, chooseWord } from "../../../moment-taste";
import type { Changed, clipsApi } from "../../protocol";

type MomentsMethod = "moments.get" | "moments.set" | "moments.word" | "moments.try";

/** What counts as a moment, for one streamer or for all. It counts from the next look at a recording. */
export function momentsHandlers({
    changed,
}: {
    changed: (change: Changed) => void;
}): Pick<RpcHandlers<typeof clipsApi, object>, MomentsMethod> {
    return {
        "moments.get": ({ streamer }) => readMoments(streamer),
        "moments.set": ({ streamer, reason, ...choice }) => {
            chooseReason(streamer, reason, choice);
            changed({ what: "streamer", id: streamer });
            return readMoments(streamer);
        },
        "moments.word": ({ streamer, word, who, on }) => {
            chooseWord(streamer, word, who, on);
            changed({ what: "streamer", id: streamer });
            return readMoments(streamer);
        },
        "moments.try": ({ streamer, word, who }) => tryWord(streamer, word, who),
    };
}
