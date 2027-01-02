import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { logger } from "@genesiscz/utils/logger";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { locateCandidate, setMomentLevel } from "../../../cut";
import { readMoments, tryWord } from "../../../moment-page";
import { chooseReason, chooseWord } from "../../../moment-taste";
import type { Changed, clipsApi } from "../../protocol";
import { CLIPS_ERRORS } from "../../protocol";

type MomentsMethod = "clips.momentLevel" | "moments.get" | "moments.set" | "moments.word" | "moments.try";

const log = logger.child({ component: "clips:service" });

/** What counts as a moment, for one streamer or for all. It counts from the next look at a recording. */
export function momentsHandlers({
    changed,
}: {
    changed: (change: Changed) => void;
}): Pick<RpcHandlers<typeof clipsApi, object>, MomentsMethod> {
    return {
        "clips.momentLevel": ({ moment, level }) => {
            let found: ReturnType<typeof locateCandidate>;

            try {
                found = locateCandidate(moment);
            } catch (error) {
                log.debug({ error, moment }, "a level for a moment that is not there");
                throw new RpcError(CLIPS_ERRORS.notFound, "This moment is not there any more.");
            }

            const candidate = setMomentLevel(moment, level);
            changed({ what: "recording", id: found.file.vod.id });
            return { candidate };
        },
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
