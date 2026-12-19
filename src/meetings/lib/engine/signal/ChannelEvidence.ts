import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { TemporaryArtifacts } from "@genesiscz/utils/fs/temporary-artifacts";
import { collectEcho, type EchoCache, readEchoCache } from "@genesiscz/utils/meetings/echo";
import { type ChannelEnergy, channelEnergy } from "@genesiscz/utils/meetings/energy";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { probeAudio } from "../../audio";
import { defineMeetingPart } from "../modes/defineMeetingPart";

/** Maximum duration of one continuous physical track in the local engine. */
export const MAX_RECORDING_SEC = 3 * 60 * 60;

type Input = Parameters<typeof readEchoCache>[0];

export interface ChannelEvidence {
    readonly requiresVerifiedInput: boolean;
    alternative?(line: LineEvidence): "mic" | "call" | undefined;
    measure?(input: { audioPath: string; source: string }, signal?: AbortSignal): Promise<ChannelEnergy | undefined>;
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
    /** First use of a preserved recording. No prior suggest, calibration, or durable cache required. */
    async measure({ audioPath, source }: { audioPath: string; source: string }, signal?: AbortSignal) {
        signal?.throwIfAborted();
        if (!Bun.which("ffmpeg") || !Bun.which("ffprobe")) {
            return;
        }
        const probe = await probeAudio(audioPath, { signal });
        if (
            probe.channels !== 2 ||
            probe.tracks !== 1 ||
            !(probe.durationSec > 0) ||
            probe.durationSec > MAX_RECORDING_SEC
        ) {
            return;
        }
        const verify = async () => {
            if ((await sha256FileAsync(audioPath, { signal })) !== source) {
                throw new Error("Cannot calibrate a changed recording");
            }
        };
        await verify();
        const scratch = new TemporaryArtifacts({ prefix: "meetings-energy", maxFiles: 1 });
        try {
            const energy = await channelEnergy(audioPath, scratch.allocate("bin"), signal);
            await verify();
            return energy;
        } finally {
            scratch.dispose();
        }
    }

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

/** A strong, calibrated disagreement may select an excerpt for inspection.
 * This never changes the reported side or the set of clean voice samples. */
class PhysicalChannels extends MeasuredChannels {
    alternative(line: LineEvidence) {
        const { energyMicRaw: raw, energyMic: clean } = line;
        if (raw === undefined || clean === undefined || line.tie) {
            return;
        }
        if (raw <= 0.2 && clean <= 0.2) {
            return "call" as const;
        }
        if (raw >= 0.8 && clean >= 0.8) {
            return "mic" as const;
        }
    }
}

export const channels = defineMeetingPart<ChannelEvidence>()({
    recorded: () => new RecordedChannels(),
    verified: () => new RecordedChannels(true),
    measured: () => new MeasuredChannels(),
    physical: () => new PhysicalChannels(),
});
