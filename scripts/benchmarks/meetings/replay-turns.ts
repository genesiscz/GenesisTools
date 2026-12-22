import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { EMBEDDING_MODEL, SEGMENTATION_MODEL } from "@genesiscz/utils/ai/local/runtimes/sherpa/models";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import { RecordingCapture } from "../../../src/meetings/lib/engine/diarization/RecordingCapture";
import { decodeTrack, voiceBounds } from "../../../src/meetings/lib/engine/input/RecordingInputs";
import { MeetingEngine } from "../../../src/meetings/lib/engine/MeetingEngine";
import { readJson, writeReceipt } from "./regression-inputs";

/** macOS prevents nesting a second sandbox. Run the normal read-only detector on a verified
 * copy before the blind reader starts. The only transport is a content-bound anonymous result.
 */
export async function replayTurns(scratch: string, file?: string) {
    const target = join(scratch, "turns.json");
    if (file && existsSync(file)) {
        writeReceipt(target, RecordingCapture.read(readJson(file)).export());
        return;
    }
    const record = meetingRecordSchema.parse(readJson(join(scratch, "case", "meeting.json")));
    const audio = Object.values(record.audio?.sources ?? {})[0];
    const path = join(scratch, "case", "recording.ogg");
    assert.ok(audio && audio.sha256 === sha256File(path) && !audio.pieces);
    const engine = MeetingEngine.named("automatic");
    const models = { embedding: EMBEDDING_MODEL.file, segmentation: SEGMENTATION_MODEL.file };
    const assets = {
        embeddingDigest: sha256File(models.embedding),
        segmentationDigest: sha256File(models.segmentation),
    };
    const capture = new RecordingCapture();
    const right = record.evidence?.channels?.layout === "right-mic";
    for (const channel of [0, 1] as const) {
        const seat = (channel === 1) === right ? "mic" : "call";
        const { pcm } = await decodeTrack({ piece: { ...audio, path, offsetMs: 0 }, seat, channel });
        const bounds = voiceBounds(record.seats, seat);
        const result = await engine.diarizer.detect({ pcm, models, lines: [], timeoutMs: 240000, bounds });
        if (result.kind === "empty") {
            continue;
        }
        if (result.kind !== "ok") {
            throw new Error(`Required local detector failed (${result.reason})`);
        }
        // The key carries the bound the detector applied, which is the one its replay will ask for.
        const applied = result.runtime?.settings.maxVoices;
        const maxVoices = typeof applied === "number" ? applied : undefined;
        capture.keep({ ...assets, address: pcm.address, backend: engine.diarizer.id, maxVoices }, result);
    }
    assert.equal(sha256File(path), audio.sha256);
    const rows = capture.export();
    RecordingCapture.read(rows);
    writeReceipt(target, rows);
    if (file) {
        writeReceipt(file, rows);
    }
}
