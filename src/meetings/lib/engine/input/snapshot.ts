import { join } from "node:path";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { sha256Json } from "@genesiscz/utils/hash";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { type MeetingRecord, type MeetingStore, SOURCE_COPY_FOLDER } from "@genesiscz/utils/meetings/record";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { frameIndexPath, ocrPath } from "../../frame-index";
import { StaleSuggestionError, type SuggestInputs } from "../../suggest";
import { RecordingProfiles, type TeachesWholeVoices } from "../learning/RecordingProfiles";

// Clone plain inputs once at the planner boundary. The owner of a capability
// remains responsible for disposal. A planner never receives a store handle.
function freezeTree(value: unknown) {
    if (!value || typeof value !== "object" || Object.isFrozen(value) || ArrayBuffer.isView(value)) {
        return;
    }
    Object.freeze(value);
    for (const nested of Object.values(value)) {
        freezeTree(nested);
    }
}

export function captureInputs(source: SuggestInputs) {
    const { energyMicShare, wordCheck, samePerson, ...data } = source;
    const captured = structuredClone(data);
    freezeTree(captured);
    const inputs: SuggestInputs = Object.freeze({
        ...captured,
        energyMicShare,
        samePerson,
        wordCheck:
            wordCheck &&
            Object.freeze({
                provider: wordCheck.provider,
                language: wordCheck.language,
                verdict: wordCheck.verdict.bind(wordCheck),
                dispose() {
                    /* The collecting operation owns the dictionary. */
                },
            }),
    });
    return { inputs, digest: sha256Json(captured) };
}

// Record content is checked by applySuggestionChanges under the writer lock.
// Files beside the record can be replaced without editing the record itself.
// Compare their identity cheaply, without reading audio inside that lock.
export function captureSuggestionRevision({
    store,
    record,
    screen,
    profileHistory,
    wholeVoices,
    settings = true,
}: {
    store: MeetingStore;
    record: MeetingRecord;
    screen?: boolean;
    profileHistory?: boolean;
    /** With `profileHistory`: the projects whose whole voices teach the guesses (`wholeVoiceTeachers`). */
    wholeVoices?: TeachesWholeVoices;
    /** False: the caller compares the settings by their values. */
    settings?: boolean;
}) {
    const folder = store.folder(record.id);
    const paths = [
        ...(settings ? [new MeetingsConfigStore().path] : []),
        ...["clock", "meeting", "evidence"].map((name) => join(folder, SOURCE_COPY_FOLDER, `${name}.json`)),
        join(folder, "decisions.ndjson"),
        ...(screen ? [frameIndexPath(folder), ocrPath(folder)] : []),
        ...(profileHistory ? RecordingProfiles.sources(store, record, wholeVoices) : []),
        toolDataDir("meetings", "voice-library", "library.json"),
        ...(record.project ? [toolDataDir("meetings", "voices", `${record.project}.json`)] : []),
        ...record.context.flatMap((c) => (c.kind === "file" && !c.file ? [c.ref] : [])),
        ...Object.values(record.audio?.sources ?? {}).flatMap((a) => [a.path, ...(a.pieces ?? []).map((p) => p.path)]),
        ...(record.join?.parts ?? []).flatMap((p) => (p.audio ? [p.audio.path] : [])),
    ];
    const read = () => sha256Json(paths.map(fileIdentity));
    const digest = read();
    return Object.assign(
        () => {
            if (read() !== digest) {
                throw new StaleSuggestionError(record.id);
            }
        },
        { digest }
    );
}
