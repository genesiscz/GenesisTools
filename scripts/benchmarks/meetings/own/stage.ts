/** How an arm of `arms.ts` gets into the replay folder of one meeting. `finish.ts` calls it, and nothing else does. */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { mergeParticipants } from "@genesiscz/utils/meetings/participant-names";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { KEPT_DETECTIONS_FILE } from "../../../../src/meetings/lib/engine/diarization/KeptDetections";
import { KEPT_LINE_VOICES_FILE } from "../../../../src/meetings/lib/engine/embedding/KeptLineVoices";
import { OWN_CHANNELS_FILE, OWN_TRANSCRIPT_FILE } from "../../../../src/meetings/lib/own-recording/files";
import { peopleOfOwnRecording } from "../../../../src/meetings/lib/own-recording/people";
import { CALL_READINGS_FILE } from "../../../../src/meetings/lib/own-recording/readings";
import { type EvidenceArm, OWN_SOUND_CACHES, ownAloneRecord, readOwnSide } from "./arms";

type Clone = (from: string, to: string) => void;

function save(file: string, text: string): void {
    writeFileSync(file, text, { mode: 0o600 });
}

/**
 * Puts what the arm knows into the replay folder `to` and gives the record that belongs to it. `from` is the meeting in
 * the scratch store, with the side that `prepareOwnSide` made. The replay already holds the files of the meeting itself.
 */
export function stageArm(options: {
    arm: EvidenceArm;
    record: MeetingRecord;
    from: string;
    to: string;
    keptVoices: boolean;
    clone: Clone;
}): MeetingRecord {
    const { arm, record, from, to, clone } = options;
    const kept = join("evidence", KEPT_DETECTIONS_FILE);

    if (arm.channels) {
        clone(join(from, OWN_CHANNELS_FILE), join(to, OWN_CHANNELS_FILE));
    }

    if (arm.prefer) {
        const file = join(to, "..", "config.json");
        const config = SafeJSON.parse(readFileSync(file, "utf8"));
        config.global = {
            ...config.global,
            sources: {
                ...config.global?.sources,
                prefer: { ...config.global?.sources?.prefer, channels: arm.prefer },
            },
        };
        save(file, SafeJSON.stringify(config, null, 2));
    }

    if (!arm.alone) {
        if (options.keptVoices && existsSync(join(from, kept))) {
            clone(join(from, kept), join(to, kept));
        }

        return record;
    }

    const side = readOwnSide(from);

    if (!side) {
        throw new Error(`${record.id}: our own side is not prepared (run ../own/compare.ts)`);
    }

    for (const [name, own] of Object.entries(OWN_SOUND_CACHES)) {
        const cache = join(from, "evidence", own);
        const target = join(to, "evidence", name);

        if (!existsSync(cache) || (name === KEPT_DETECTIONS_FILE && !options.keptVoices)) {
            continue;
        }

        if (name === "echo.json") {
            // The echo cache names its sound file, and that file is in the replay now.
            save(target, readFileSync(cache, "utf8").replaceAll(`${from}/`, `${to}/`));
        } else {
            clone(cache, target);
        }
    }

    save(
        join(to, OWN_TRANSCRIPT_FILE),
        SafeJSON.stringify({
            version: 1,
            provider: "other-app",
            model: "other-app",
            language: "auto",
            madeAt: side.startedAt,
            transcript: side.transcript,
        })
    );

    if (arm.readings && side.readings.length) {
        save(join(to, CALL_READINGS_FILE), side.readings.map((row) => `${SafeJSON.stringify(row)}\n`).join(""));
    }

    return ownAloneRecord(record, {
        startedAt: side.startedAt,
        audio: { ...side.audio, path: side.audio.path.replace(`${from}/`, `${to}/`) },
    });
}

/**
 * The voices of an earlier run in a replay folder that no arm fills. An `asIs` replay is a clone of the meeting, so it
 * already holds them, and without `keptVoices` they go: a replay measures the grouping of this code.
 */
export function stageKeptVoices(options: {
    from: string;
    to: string;
    /** The line voices that runs of the benchmark saved for this meeting. */
    lineVoices: string;
    asIs: boolean;
    armed: boolean;
    keptVoices: boolean;
    clone: Clone;
}): void {
    const { from, to, lineVoices, asIs, armed, keptVoices, clone } = options;
    const heard = join("evidence", KEPT_DETECTIONS_FILE);

    if (!keptVoices) {
        if (asIs && existsSync(join(to, heard))) {
            unlinkSync(join(to, heard));
        }

        return;
    }

    if (armed || !existsSync(join(from, heard))) {
        return;
    }

    if (!asIs) {
        clone(join(from, heard), join(to, heard));
    }

    if (existsSync(lineVoices)) {
        clone(lineVoices, join(to, "evidence", KEPT_LINE_VOICES_FILE));
    }
}

/** The people that our own recording brings into its record when its words become the lines (`transcribeOwnRecording`). */
export async function joinOwnPeople(store: MeetingStore, meeting: string): Promise<void> {
    const record = store.read(meeting)!;
    const timelineZeroMs = Date.parse(record.recording!.clock!.startedAt);
    const people = peopleOfOwnRecording({ store, record, timelineZeroMs });
    await store.update(meeting, { command: "transcribe", change: "the people of our own recording" }, (next) => {
        next.participants = mergeParticipants(next.participants, people);
    });
}

/** Keeps the voices that a replay found on our tracks, so the next arm hears nothing twice. */
export function keepOwnVoices(options: { from: string; to: string; clone: Clone }): void {
    const found = join(options.from, "evidence", KEPT_DETECTIONS_FILE);

    if (existsSync(found)) {
        options.clone(found, join(options.to, "evidence", OWN_SOUND_CACHES[KEPT_DETECTIONS_FILE]!));
    }
}
