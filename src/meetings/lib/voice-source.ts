import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeetingSample, MeetingSampleReader } from "@genesiscz/utils/ai/voices/from-meetings";
import { RECORDING_RATE } from "@genesiscz/utils/ai/voices/recording";
import { logger } from "@genesiscz/utils/logger";
import { samePerson } from "@genesiscz/utils/meetings/people";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { listProjectVoices, voiceSample } from "./voices";

const { log } = logger.scoped("meetings-voice-source");
const DECODE_TIMEOUT_MS = 30_000;

/**
 * What the voices read from meetings: the confirmed samples of `tools meetings voices samples`, with their sound. It
 * reads only.
 */
export function meetingVoiceSource(store = new MeetingStore()): MeetingSampleReader {
    return {
        async samples(names) {
            const seen = new Set<string>();
            const found: MeetingSample[] = [];

            for (const { name: person } of names) {
                const { people } = await listProjectVoices({ store, person });

                for (const row of people) {
                    const owners = [row.owner, ...row.samples.map(({ owner }) => owner)];

                    // The listing matches names loosely. Nobody else's voice is ever taken.
                    if (!owners.some((owner) => samePerson(owner, { name: person }))) {
                        continue;
                    }

                    for (const sample of row.samples) {
                        if (!sample.available || seen.has(sample.id)) {
                            continue;
                        }

                        seen.add(sample.id);
                        const start = store.read(sample.meeting)?.start;
                        found.push({
                            meeting: sample.meeting,
                            line: sample.source.lineKey,
                            fromSec: sample.fromSec,
                            toSec: sample.toSec,
                            seat: sample.seat,
                            words: sample.words,
                            doubtful: Boolean(sample.soundsLike || sample.otherLine || sample.severalVoices),
                            spokenAt: new Date(
                                Date.parse(start ?? sample.confirmedAt) + (start ? sample.fromSec * 1000 : 0)
                            ).toISOString(),
                            audio: () => soundOf(store, { person: row.person, id: sample.id }),
                        });
                    }
                }
            }

            return found;
        },
    };
}

async function soundOf(
    store: MeetingStore,
    which: { person: string; id: `vs_${string}` }
): Promise<Float32Array | null> {
    const folder = mkdtempSync(join(tmpdir(), "gt-voice-"));

    try {
        const slice = await voiceSample({ store, ...which });
        const raw = join(folder, "piece.f32");
        const channel = slice.channel === undefined ? [] : ["-af", `pan=mono|c0=c${slice.channel}`];
        const window = ["-ss", String(slice.fileFromSec), "-t", String(slice.fileToSec - slice.fileFromSec)];
        const output = ["-vn", ...channel, "-ac", "1", "-ar", String(RECORDING_RATE), "-f", "f32le", raw];
        await runVideoCommand({
            command: ["ffmpeg", "-nostdin", "-v", "error", "-y", ...window, "-i", slice.path, ...output],
            timeoutMs: DECODE_TIMEOUT_MS,
        });
        return new Float32Array(new Uint8Array(readFileSync(raw)).buffer);
    } catch (error) {
        // One sample whose sound is gone takes nothing from the others.
        log.debug({ error, sample: which.id }, "the sound of a voice sample cannot be read");
        return null;
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
}
