// lint-rules-ignore: the video toolset lives in its tool; the table loads this module only when a REPL asks for it
import { videoApi, videoCalls } from "@app/video/lib/api";
import { callsWithSignal } from "@genesiscz/utils/api-descriptor";
import { ReplToolset } from "@genesiscz/utils/repl/toolset";

export class VideoToolset extends ReplToolset {
    readonly api = videoApi;

    async bootstrap(): Promise<Record<string, unknown>> {
        return { video: callsWithSignal(videoApi, videoCalls) };
    }
}
