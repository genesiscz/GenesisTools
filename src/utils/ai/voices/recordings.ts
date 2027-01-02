import {
    chmodSync,
    constants,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { aiDataDir } from "../config/paths";
import { personConsent } from "./consent";
import { prepareRecording } from "./recording";
import { getLearnedVoice, listLearnedVoices, newVoiceId, noteRecordingOf } from "./store";
import { trashVoiceFiles } from "./trash";
import { CONSENT_KINDS, LEARNED_VOICE_ID, type LearnedVoice, type Send, sendSchema } from "./types";

/**
 * The library of spoken recordings, `<ai data>/recordings/<id>/`: the sound with its original bytes and
 * `recording.json`. A voice can be learned from it again with another model. Nothing removes a recording by itself:
 * forgetting a voice leaves it, and only a person removes one (`removeRecording`).
 */

const RECORD = "recording.json";
/** A recording of a library can be long, so only the check of its speech has an upper end. */
const LONGEST_SEC = 600;

const textPieceSchema = z.object({ fromSec: z.number(), toSec: z.number(), text: z.string() });

const meetingPieceSchema = z.object({
    meeting: z.string(),
    line: z.string(),
    fromSec: z.number(),
    toSec: z.number(),
});

export const recordingSourceSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("microphone") }),
    z.object({ kind: z.literal("file"), fileName: z.string() }),
    z.object({ kind: z.literal("meetings"), pieces: z.array(meetingPieceSchema).min(1) }),
]);
export type RecordingSource = z.infer<typeof recordingSourceSchema>;

export const recordingTextSchema = z.object({
    full: z.string(),
    from: z.enum(["read-aloud", "transcript", "none"]),
    /** Where each stretch of the text stands in the sound. */
    pieces: z.array(textPieceSchema).optional(),
});
export type RecordingText = z.infer<typeof recordingTextSchema>;

export const NO_TEXT: RecordingText = { full: "", from: "none" };

export const voiceRecordingSchema = z.object({
    version: z.literal(1),
    id: z.string().regex(LEARNED_VOICE_ID),
    person: z.string().min(1),
    /** True only for the own voice of the person who uses this Mac. */
    owner: z.boolean(),
    language: z.string(),
    text: recordingTextSchema,
    recordedAt: z.string(),
    savedAt: z.string(),
    seconds: z.number(),
    sha256: z.string(),
    /** The name of the sound file beside the record. */
    sound: z.string().regex(/^sound(\.[a-z0-9]{1,8})?$/),
    consent: z.object({ kind: z.enum(CONSENT_KINDS), at: z.string() }),
    source: recordingSourceSchema,
    /** Where a person said it may go. Only a recording that needs its own yes has any: see `sends.ts`. */
    sends: z.array(sendSchema).optional(),
});
export type VoiceRecording = z.infer<typeof voiceRecordingSchema>;

export const recordingsDir = (): string => aiDataDir("recordings");

export function recordingDir(id: string): string {
    if (!LEARNED_VOICE_ID.test(id)) {
        throw new Error(`${id} is not the id of a recording`);
    }

    return join(recordingsDir(), id);
}

export const recordingSound = ({ id, sound }: Pick<VoiceRecording, "id" | "sound">): string =>
    join(recordingDir(id), sound);

function read(id: string): VoiceRecording {
    const raw = SafeJSON.parse(readFileSync(join(recordingDir(id), RECORD), "utf8"), { strict: true });
    const record = voiceRecordingSchema.parse(raw);

    if (record.id !== id) {
        throw new Error(`The folder of the recording ${id} holds the record of ${record.id}`);
    }

    return record;
}

/** The oldest first. A folder that cannot be read is left where it is and named in the log. */
export function listRecordings(): VoiceRecording[] {
    const root = recordingsDir();

    if (!existsSync(root)) {
        return [];
    }

    return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && LEARNED_VOICE_ID.test(entry.name))
        .flatMap((entry) => {
            try {
                return [read(entry.name)];
            } catch (error) {
                logger.warn({ error, id: entry.name }, "[voices] a recording folder cannot be read");
                return [];
            }
        })
        .sort((a, b) => a.savedAt.localeCompare(b.savedAt));
}

export function getRecording(id: string): VoiceRecording {
    if (!LEARNED_VOICE_ID.test(id) || !existsSync(join(recordingDir(id), RECORD))) {
        throw new Error(`The recording "${id}" is not in the library. The recordings: voice recordings list`);
    }

    return read(id);
}

export const findRecordingBySha = (sha256: string): VoiceRecording | undefined =>
    listRecordings().find((record) => record.sha256 === sha256);

/** The learned voices that were learned from this recording. */
export const voicesOfRecording = (record: VoiceRecording, voices = listLearnedVoices()): LearnedVoice[] =>
    voices.filter(({ recording }) => recording.id === record.id || recording.sha256 === record.sha256);

/** Writes where this recording may go. Only `sends.ts` changes that. */
export function noteSendsOfRecording(id: string, sends: Send[]): void {
    const record = voiceRecordingSchema.parse({ ...getRecording(id), sends });
    atomicWriteFileSync(join(recordingDir(id), RECORD), SafeJSON.stringify(record, null, 2), { mode: 0o600 });
}

export interface NewRecording {
    /** The sound, whose bytes are kept as they are. A link is followed. */
    file: string;
    person: string;
    owner: boolean;
    language: string;
    text?: RecordingText;
    recordedAt?: string;
    consent: VoiceRecording["consent"];
    source: RecordingSource;
    signal?: AbortSignal;
}

/** Refuses a file with no speech in it, and answers with its length. */
async function lengthOf(file: string, signal?: AbortSignal): Promise<number> {
    const work = mkdtempSync(join(tmpdir(), "gt-voice-"));

    try {
        const heard = await prepareRecording({
            path: file,
            into: work,
            limits: { min: 0, max: LONGEST_SEC, best: "" },
            signal,
        });
        return heard.originalSeconds;
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}

const soundName = (file: string) => {
    const ext = extname(file).toLowerCase();
    return /^\.[a-z0-9]{1,8}$/.test(ext) ? `sound${ext}` : "sound";
};

/**
 * Puts a recording into the library. The same bytes are never kept twice: the one that is there is answered, with its
 * record as it was.
 */
export async function saveRecording(input: NewRecording): Promise<{ recording: VoiceRecording; isNew: boolean }> {
    const file = realpathSync(input.file);
    const sha256 = await sha256FileAsync(file, { signal: input.signal });
    const kept = findRecordingBySha(sha256);

    if (kept) {
        return { recording: kept, isNew: false };
    }

    const seconds = await lengthOf(file, input.signal);
    const now = new Date().toISOString();
    const record = voiceRecordingSchema.parse({
        version: 1,
        id: newVoiceId(input.person),
        person: input.person,
        owner: input.owner,
        language: input.language,
        text: input.text ?? NO_TEXT,
        recordedAt: input.recordedAt ?? now,
        savedAt: now,
        seconds,
        sha256,
        sound: soundName(input.file),
        consent: { kind: input.consent.kind, at: input.consent.at },
        source: input.source,
    });
    mkdirSync(recordingsDir(), { recursive: true, mode: 0o700 });
    const staged = join(recordingsDir(), `.new-${record.id}`);
    mkdirSync(staged, { mode: 0o700 });

    try {
        const sound = join(staged, record.sound);
        copyFileSync(file, sound, constants.COPYFILE_FICLONE);
        chmodSync(sound, 0o600);
        writeFileSync(join(staged, RECORD), SafeJSON.stringify(record, null, 2), { mode: 0o600 });
        renameSync(staged, recordingDir(record.id));
    } catch (error) {
        // Only the copy that was made now goes: a half written recording is speech that nobody sees.
        rmSync(staged, { recursive: true, force: true });
        throw error;
    }

    return { recording: record, isNew: true };
}

/**
 * Says which voices were learned from a recording. A voice is linked only when it was learned from these very bytes,
 * so a link can never claim something that nobody knows.
 */
export function linkVoices(recording: VoiceRecording, voices: readonly LearnedVoice[]): void {
    const other = voices.filter((voice) => voice.recording.sha256 !== recording.sha256);

    if (other.length > 0) {
        const names = other.map(({ id }) => id).join(", ");
        throw new Error(`These voices were learned from another file, so nothing was linked: ${names}`);
    }

    for (const voice of voices) {
        noteRecordingOf(voice.id, recording.id);
    }
}

/**
 * Takes a file into the library and links it to voices that were learned from it before. With voices the consent is
 * the one that the person gave then, and the bytes have to be the ones those voices were learned from. Without one,
 * only a person adds a recording.
 */
export async function adoptRecording({
    file,
    person,
    language,
    text,
    voiceIds = [],
    writtenConsent = false,
    agent,
}: {
    file: string;
    person: string;
    language: string;
    text?: string;
    voiceIds?: readonly string[];
    writtenConsent?: boolean;
    /** Who runs this: see `personConsent`. */
    agent?: string | null;
}): Promise<{ recording: VoiceRecording; isNew: boolean; voices: LearnedVoice[] }> {
    const voices = voiceIds.map((id) => getLearnedVoice(id));
    const kinds = new Set(voices.map((voice) => voice.consent.kind));

    if (kinds.size > 1) {
        throw new Error("These voices were learned with different kinds of consent, so they are not one recording");
    }

    if (voices.length > 0) {
        const sha256 = await sha256FileAsync(file);
        const other = voices.filter((voice) => voice.recording.sha256 !== sha256);

        if (other.length > 0) {
            const names = other.map(({ id }) => id).join(", ");
            throw new Error(`These voices were learned from another file, so nothing was added: ${names}`);
        }
    }

    const consent =
        voices[0]?.consent ?? personConsent({ kind: writtenConsent ? "written-consent" : "own-voice", agent });
    const said = text?.trim();
    const saved = await saveRecording({
        file,
        person,
        owner: consent.kind === "own-voice",
        language,
        text: said ? { full: said, from: "transcript" } : NO_TEXT,
        recordedAt: statSync(file).mtime.toISOString(),
        consent,
        source: { kind: "file", fileName: basename(file) },
    });
    linkVoices(saved.recording, voices);
    return { ...saved, voices };
}

/** To the trash of `tools rm`, as a forgotten voice goes. The caller has made sure that a person asks. */
export function removeRecording(id: string): VoiceRecording {
    const record = getRecording(id);
    trashVoiceFiles([recordingDir(id)], "ai-voice-recording");
    return record;
}
