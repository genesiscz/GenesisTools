import { type LiveSttSession, type LiveTranscriptEvent, openPcmSource } from "@genesiscz/utils/ai/stt";
import { ui } from "@genesiscz/utils/cli/ui";
import { logger } from "@genesiscz/utils/logger";
import { capsuleLevelFromPcm, type VoiceCapsuleHandle } from "./voice-capsule";

const { log } = logger.scoped("voice-capsule");

/** The transcript side of the capsule: what is heard, as it is heard. */
export function showOnCapsule(capsule: VoiceCapsuleHandle | null, event: LiveTranscriptEvent): void {
    if (!capsule) {
        return;
    }

    switch (event.kind) {
        case "speech_start":
            capsule.send({ kind: "state", state: "listening" });
            return;
        case "partial":
            capsule.send({ kind: "partial", text: event.text });
            return;
        case "final":
            capsule.send({ kind: "final", text: event.text });
            return;
        case "error":
            capsule.send({ kind: "state", state: "error" });
            return;
        default:
            return;
    }
}

export async function pumpAudio(
    session: Pick<LiveSttSession, "write" | "end">,
    input: string,
    signal: AbortSignal,
    capsule: VoiceCapsuleHandle | null
): Promise<void> {
    const source = await openPcmSource({ input, sampleRateHz: 16000, signal });
    ui.info(`listening on ${source.label} (${source.sampleRateHz} Hz)`);
    let frames = 0;
    try {
        for await (const frame of source.frames()) {
            session.write(frame);
            // The capsule drops levels above 30 Hz itself, so the bars follow the voice without the
            // pump caring how fast the source paces frames.
            capsule?.send({ kind: "level", rms: capsuleLevelFromPcm(frame) });
            frames++;
        }
    } catch (error) {
        if (!signal.aborted) {
            throw error;
        }
    } finally {
        session.end();
        await source.close();
        log.debug({ frames, source: source.label }, "audio pump finished");
    }
}
