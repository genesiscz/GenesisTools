/** The rule of a cold voice library: it holds nothing that the scored recording taught. */
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { SampleSource, VoicePrint } from "@genesiscz/utils/meetings/voice-library";

/** The SHA-256 of every source recording of a meeting, and of each piece of a joined one. */
export function audioDigests(record: Pick<MeetingRecord, "audio">): Set<string> {
    const digests = new Set<string>();
    for (const audio of Object.values(record.audio?.sources ?? {})) {
        digests.add(audio.sha256);
        for (const piece of audio.pieces ?? []) {
            digests.add(piece.sha256);
        }
    }

    return digests;
}

/**
 * True for a sample that was learnt from the scored recording. A second record of the same call without a parent link
 * is its own root, so only the digest of its audio shows that it holds the same sound.
 */
export function taughtBy(
    sample: Pick<VoicePrint, "meeting" | "sourceSha"> & { source: Pick<SampleSource, "rootMeeting"> },
    scored: { meeting: string; digests: ReadonlySet<string> }
): boolean {
    return (
        sample.meeting === scored.meeting ||
        sample.source.rootMeeting === scored.meeting ||
        scored.digests.has(sample.sourceSha)
    );
}
