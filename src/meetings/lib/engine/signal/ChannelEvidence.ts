import { TemporaryArtifacts } from "@genesiscz/utils/fs/temporary-artifacts";
import { collectEcho, type EchoCache, readEchoCache } from "@genesiscz/utils/meetings/echo";
import { defineMeetingPart } from "../modes/defineMeetingPart";

type Input = Parameters<typeof readEchoCache>[0];

export interface ChannelEvidence {
    readonly requiresVerifiedInput: boolean;
    preview(input: Input, signal?: AbortSignal): Promise<EchoCache | undefined>;
}

/** A stored comparison may require verified PCM from its caller. It never starts a decoder. */
class RecordedChannels implements ChannelEvidence {
    constructor(readonly requiresVerifiedInput = false) {}
    async preview(input: Input, signal?: AbortSignal) {
        signal?.throwIfAborted();
        return readEchoCache(input);
    }
}

/** A missing estimate is different from the absence of playback. Measure it without collecting into the store. */
class MeasuredChannels extends RecordedChannels {
    override async preview(input: Input, signal?: AbortSignal) {
        const cache = await super.preview(input, signal);
        signal?.throwIfAborted();
        if (cache || input.layout === "unknown" || !Bun.which("ffmpeg") || !Bun.which("ffprobe")) {
            return cache;
        }
        const scratch = new TemporaryArtifacts({ prefix: "meetings-echo", maxFiles: 1 });
        try {
            return await collectEcho({ ...input, cachePath: scratch.allocate("json"), signal });
        } finally {
            scratch.dispose();
        }
    }
}

export const channels = defineMeetingPart<ChannelEvidence>()({
    recorded: () => new RecordedChannels(),
    verified: () => new RecordedChannels(true),
    measured: () => new MeasuredChannels(),
});
