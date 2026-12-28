import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { quotesFor, speechModelMatches } from "@genesiscz/utils/ai/catalog/speech";
import { registerBuiltInPlugins } from "@genesiscz/utils/ai/providers/plugins";
import { tryProviderPlugin } from "@genesiscz/utils/ai/providers/registry";
import { taskModelDefault } from "@genesiscz/utils/ai/tasks/task-models";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { mergeParticipants } from "@genesiscz/utils/meetings/participant-names";
import { MEETING_UNCHANGED, type MeetingRecord, type MeetingStore } from "@genesiscz/utils/meetings/record";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { LockTimeoutError, withFileLock } from "@genesiscz/utils/storage/file-lock";
import type { EvidenceSegment } from "@genesiscz/utils/transcribe/evidence";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { z } from "zod";
import { CallTimeline } from "../call-timeline";
import { COMMENTS_FILE, MeetingComments } from "../comments";
import type { OpenedMeeting } from "../opened-meeting";
import { errorText } from "../shared";
import { AUDIO_FOLDER, type SoundPiece, type SoundTrack } from "../sound";
import { recordSourceAudio } from "../source-audio";
import { sourceRefOf } from "../sources";
import { measureOwnChannels, type OwnChannels, readOwnChannels } from "./channels";
import { withoutEcho } from "./echo-words";
import { OWN_TRANSCRIPT_FILE } from "./files";
import { type HeardLanguage, inLanguages, type LanguageShares, languageSamples, languagesOfSides } from "./language";
import { FrameModelListener, type Listener, SPEECH_RATE } from "./listen";
import { peopleOfOwnRecording } from "./people";
import { recorderTracksOf } from "./recorder-tracks";
import { ownWordsLanguage } from "./setting";
import { TrackSound } from "./track-sound";
import { holdsPlacement, writeTwoChannels } from "./two-channels";
import { UnreadFiles, type UnreadPart, unreadPartSchema, unreadParts, unreadSentence } from "./unread";
import type { OwnWordsMade, OwnWordsPlan } from "./words-schema";
import {
    LOCAL_PROVIDER,
    languageSharesSchema,
    type OpenSpeechWriter,
    openModelWriter,
    type Said,
    SpeechOfflineError,
    type SpeechWriter,
    saidSchema,
} from "./write-down";

const { log } = logger.scoped("meetings-own-words");

/**
 * The words of our own tracks. Each track is written down alone, in its stretches of speech, so the side of a line is
 * known and never guessed. Who speaks is not asked here: the lines have one label per side, and the engine separates and
 * names the voices as in every meeting.
 */

const entrySchema = z.object({
    id: z.string(),
    startSec: z.number().nonnegative(),
    speakerId: z.number(),
    speaker: z.string(),
    text: z.string().min(1),
});
const ownWordsSchema = z.object({
    version: z.literal(1),
    provider: z.string(),
    model: z.string(),
    language: z.string(),
    madeAt: z.string(),
    transcript: z.array(entrySchema),
    /** When a file of ours gave no sound. Absent: every file was read. */
    unread: z.array(unreadPartSchema).optional(),
    /** The usual language of the meetings, when the sound chose `language`. Absent: it was set, or an older file. */
    soundChoseOver: z.string().optional(),
});

export interface OwnWords {
    transcript: TranscriptEntry[];
    model: string;
    madeAt: string;
    /** The time whose words are missing, because its sound could not be read. */
    unread: UnreadPart[];
    /** Set when the sound chose the languages the words are written in. */
    bySound?: { languages: string[]; usual: string };
}

/** The words made from our own tracks. Undefined when nobody made them, or when the file does not read. */
export function readOwnWords(folder: string): OwnWords | undefined {
    const path = join(folder, OWN_TRANSCRIPT_FILE);

    if (!existsSync(path)) {
        return undefined;
    }

    const saved = ownWordsSchema.safeParse(jsonIn(path));

    if (!saved.success) {
        log.warn({ path, issues: saved.error.issues.slice(0, 3) }, "the saved words of our own recording do not read");
        return undefined;
    }

    const { transcript, model, madeAt, unread = [], language, soundChoseOver: usual } = saved.data;
    const bySound = usual ? { bySound: { languages: language.split("+"), usual } } : {};
    return { transcript, model, madeAt, unread, ...bySound };
}

/** What the lines of a meeting lack, in sentences. Lines of another source lack nothing that our recording knows of. */
export function lineNotes(store: MeetingStore, record: MeetingRecord): string[] {
    const words = sourceRefOf(record)?.sourceId === "recorder" ? readOwnWords(store.folder(record.id)) : undefined;
    if (!words) {
        return [];
    }

    const { bySound } = words;
    return [...notesOf(words), ...(bySound ? languageNote(bySound.languages, bySound.usual, record.id) : [])];
}

const languageName = (code: string) => new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;

/** Says that the sound chose another language than the usual one, and how to choose it by hand. */
function languageNote(languages: readonly string[], usual: string, meeting: string): string[] {
    return languages.every((language) => language === usual)
        ? []
        : [
              `The recording sounds like ${languages.map(languageName).join(" and ")}, so its words are written in that. To write them in ${languageName(usual)}: ${toolCommand("meetings", "transcribe", meeting, "--language", usual)}`,
          ];
}

function jsonIn(path: string): unknown {
    try {
        return SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
    } catch (error) {
        log.warn({ error, path }, "a file of our own recording is no JSON");
        return undefined;
    }
}

type Side = EvidenceSegment["channel"];
/** The form of a label that names nobody (`isAnonymousSpeaker`), so no reader takes a side for a person. */
const LABELS: Record<Side, { speakerId: number; speaker: string }> = {
    mic: { speakerId: 1, speaker: "Speaker 1" },
    system: { speakerId: 2, speaker: "Speaker 2" },
};
const TRACK_OF: Record<Side, SoundTrack["kind"]> = { mic: "mic-raw", system: "system" };

/** The model reads windows of 30 s, and at exactly 30 s its times collapse (`AILocalProvider`). */
const CLIP_SEC = 28;
/** Speech is found on frames, so a stretch gets this much more at each end, or its first sound is cut. */
const EDGE_SEC = 0.2;
/** Stretches of one clip keep their pause up to this length. A longer silence only costs time, and models invent words in it. */
const PAUSE_SEC = 1;

/** A stretch of a track, and where it lies in the clip that the model hears. */
interface ClipPart {
    fromSec: number;
    toSec: number;
    atSec: number;
}

export interface Clip {
    side: Side;
    parts: ClipPart[];
    seconds: number;
}

interface SpokenClip {
    clip: Clip;
    language: string;
}

/** The speech of one side in clips that the model hears whole. A stretch longer than a clip stays in one piece. */
export function clipsOf(segments: readonly EvidenceSegment[], side: Side): Clip[] {
    const clips: Clip[] = [];
    let clip: Clip | undefined;

    for (const segment of segments.filter(({ channel }) => channel === side)) {
        const fromSec = Math.max(0, segment.startSec - EDGE_SEC);
        const toSec = segment.endSec + EDGE_SEC;
        const before = clip?.parts.at(-1);
        const pause = before ? fromSec - before.toSec : 0;

        if (clip && before && clip.seconds + pause + toSec - fromSec <= CLIP_SEC && pause <= 0) {
            // The two edges meet: one stretch.
            clip.seconds += toSec - before.toSec;
            before.toSec = toSec;
            continue;
        }

        const atSec: number = clip ? clip.seconds + Math.min(PAUSE_SEC, Math.max(0, pause)) : 0;

        if (clip && atSec + toSec - fromSec <= CLIP_SEC) {
            clip.parts.push({ fromSec, toSec, atSec });
            clip.seconds = atSec + toSec - fromSec;
        } else {
            clip = { side, parts: [{ fromSec, toSec, atSec: 0 }], seconds: toSec - fromSec };
            clips.push(clip);
        }
    }

    return clips;
}

/** The transcript second of a second of the clip. In a pause between two stretches: the edge that is nearer. */
function toTranscript(clip: Clip, sec: number): number {
    let nearest = { distance: Number.POSITIVE_INFINITY, sec: 0 };

    for (const { fromSec, toSec, atSec } of clip.parts) {
        const at = Math.min(Math.max(sec, atSec), atSec + toSec - fromSec);
        const distance = Math.abs(sec - at);

        // On a tie the later stretch wins: a line starts with the speech after the pause.
        if (distance <= nearest.distance) {
            nearest = { distance, sec: fromSec + at - atSec };
        }
    }

    return nearest.sec;
}

/** What the model hears of a clip, by file: another clock of the same files changes nothing, another file does. */
function clipKey(options: { clip: Clip; track: TrackSound; model: string; language: string }): string {
    const { clip, track, model, language } = options;
    const place = (piece: SoundPiece, sec: number) => Math.round((sec - piece.zeroSec) * 1000);
    return sha256Json([
        1,
        model,
        language,
        clip.parts.map(({ fromSec, toSec, atSec }) => [
            Math.round(atSec * 1000),
            track
                .piecesIn(fromSec, toSec)
                .map((piece) => [basename(piece.path), place(piece, fromSec), place(piece, toSec)]),
        ]),
    ]);
}

/** The finished clips of a run, so a run that a recording or a restart stopped goes on where it was. */
const CLIPS_FILE = join("evidence", "own-words.json");
const clipsSchema = z.object({
    version: z.literal(1),
    clips: z.record(z.string(), z.array(saidSchema)),
    /** The languages that a clip sounds like, so a run that goes on writes in the language it began with. */
    languages: z.record(z.string(), languageSharesSchema).default({}),
});
type SavedClips = Pick<z.infer<typeof clipsSchema>, "clips" | "languages">;

function readClips(folder: string): SavedClips {
    const path = join(folder, CLIPS_FILE);
    const saved = existsSync(path) ? clipsSchema.safeParse(jsonIn(path)) : undefined;
    return saved?.success ? saved.data : { clips: {}, languages: {} };
}

function saveClips(folder: string, { clips, languages }: SavedClips): void {
    atomicWriteFileSync(join(folder, CLIPS_FILE), SafeJSON.stringify({ version: 1, clips, languages }));
}

/** A clip that the model heard in this run or an earlier one. */
interface HeardClip<T> {
    key: string;
    answer: T;
    isNew: boolean;
}

/** Asks the model about clips, each once: an answer is saved at once by what the model heard. */
class ClipReader {
    private readonly saved: SavedClips;
    private readonly sounds: Record<Side, TrackSound>;
    private readonly writer: ReturnType<typeof lazy<SpeechWriter>>;

    constructor(
        private readonly options: {
            folder: string;
            tracks: readonly SoundTrack[];
            unread: UnreadFiles;
            /** Provider and model. */
            model: string;
            open: () => SpeechWriter;
            signal?: AbortSignal;
        }
    ) {
        const { folder, tracks, unread, signal } = options;
        const sound = (side: Side) =>
            new TrackSound(tracks.find(({ kind }) => kind === TRACK_OF[side])?.pieces ?? [], signal, unread);
        this.saved = readClips(folder);
        this.sounds = { mic: sound("mic"), system: sound("system") };
        this.writer = lazy(options.open);
    }

    write(clip: Clip, language: string): Promise<HeardClip<Said[]>> {
        return this.once({
            clip,
            asked: language,
            answers: this.saved.clips,
            ask: (samples) => this.writer.get().write(samples, language),
        });
    }

    async languages(clip: Clip): Promise<LanguageShares> {
        const { answer } = await this.once({
            clip,
            asked: "?",
            answers: this.saved.languages,
            ask: (samples) => this.writer.get().languages(samples),
        });
        return answer;
    }

    close(): void {
        this.writer.made()?.close();
    }

    private async once<T>(options: {
        clip: Clip;
        asked: string;
        answers: Record<string, T>;
        ask: (samples: Float32Array) => Promise<T>;
    }): Promise<HeardClip<T>> {
        const { clip, asked, answers, ask } = options;
        const track = this.sounds[clip.side];
        const keyNow = () => clipKey({ clip, track, model: this.options.model, language: asked });
        let key = keyNow();
        let answer = answers[key];

        if (answer !== undefined) {
            return { key, answer, isNew: false };
        }

        const samples = await clipSamples(clip, track);
        // A file that was refused just now is no part of what the model hears.
        key = keyNow();
        answer = answers[key] ?? (await ask(samples));
        answers[key] = answer;
        saveClips(this.options.folder, this.saved);
        return { key, answer, isNew: true };
    }
}

/** Every clip with the language to write it in, when nobody set one. */
async function clipsBySound(options: {
    segments: readonly EvidenceSegment[];
    reader: ClipReader;
    usual: string;
    signal?: AbortSignal;
}): Promise<SpokenClip[]> {
    const { segments, reader, usual, signal } = options;
    const hear = async (segment: EvidenceSegment) => {
        signal?.throwIfAborted();
        return reader.languages(clipsOf([segment], segment.channel)[0]!);
    };
    const heard: HeardLanguage[] = [];

    for (const segment of languageSamples(segments)) {
        heard.push({ side: segment.channel, shares: await hear(segment) });
    }

    const sides = languagesOfSides(heard, usual);
    const clips: SpokenClip[] = [];

    for (const side of ["mic", "system"] as const) {
        const own = segments.filter(({ channel }) => channel === side);
        const [language = usual, ...others] = sides[side];
        const runs =
            others.length > 0
                ? await inLanguages({ segments: own, languages: sides[side], usual, hear })
                : [{ language, segments: own }];
        clips.push(
            ...runs.flatMap((run) => clipsOf(run.segments, side).map((clip) => ({ clip, language: run.language })))
        );
    }

    log.info({ heard: heard.length, sides, usual }, "the language of our own recording by its sound");
    return clips;
}

function linesOf(clip: Clip, key: string, said: readonly Said[]) {
    return said
        .filter(({ text }) => /[\p{L}\p{N}]/u.test(text))
        .map(({ text, fromSec, toSec }, index) => {
            const startSec = Math.round(toTranscript(clip, fromSec) * 100) / 100;
            const endSec = toTranscript(clip, toSec);
            return {
                // The id names the sound and the model, so a voice saved for a line never reads as another line's.
                id: `own-${key.slice(0, 16)}-${index + 1}`,
                startSec,
                endSec,
                side: clip.side,
                text,
                // The line's time without the pauses between the stretches of the clip.
                spoken: clip.parts.flatMap((part): Array<[number, number]> => {
                    const from = Math.max(startSec, part.fromSec);
                    const to = Math.min(endSec, part.toSec);
                    return from < to ? [[from, to]] : [];
                }),
            };
        });
}

/** Whether somebody decided or wrote something on the lines of the record. The lines must stay as they are for it. */
function hasAnswers(record: MeetingRecord, folder: string): boolean {
    const comments = join(folder, COMMENTS_FILE);
    return (
        record.items.some((item) => item.status !== "suggested") ||
        (record.speakers.assignments?.length ?? 0) > 0 ||
        Object.keys(record.speakers.labels).length > 0 ||
        (existsSync(comments) && new MeetingComments(comments).list().length > 0)
    );
}

function refusalOf(record: MeetingRecord, folder: string, tracks: readonly SoundTrack[]): string | undefined {
    const status = record.recording?.status;

    if (status === "recording" || status === "paused") {
        return `${record.id} is being recorded now. Stop the recording first.`;
    }

    if (!tracks.some((track) => track.pieces.some((piece) => existsSync(piece.path)))) {
        return `${record.id} has no sound of our own recorder.`;
    }

    return sourceRefOf(record)?.sourceId === "recorder" && hasAnswers(record, folder)
        ? `Somebody already answered or commented on the lines of ${record.id}, and new words would move them. So they stay.`
        : undefined;
}

export interface OwnWordsOptions {
    opened: OpenedMeeting;
    provider?: string;
    model?: string;
    /** A code such as `cs`, or `auto`. Without it: the setting, then what the sound shows (`language.ts`). */
    language?: string;
}

async function inputsOf(options: OwnWordsOptions) {
    const { opened } = options;
    const { record, store } = opened;
    const folder = store.folder(record.id);
    const owner = sourceRefOf(record);
    // Without another source the lines get the record's own clock, on which its items and frames are already.
    const timeline =
        owner && owner.sourceId !== "recorder" ? await opened.timeline() : CallTimeline.stored(record, store);
    const tracks = recorderTracksOf(folder, timeline.zeroMs);
    const config = await opened.config();
    registerBuiltInPlugins();
    const provider = options.provider ?? LOCAL_PROVIDER;
    const plugin = tryProviderPlugin(provider);
    const model = options.model ?? taskModelDefault(provider, "transcribe");

    if (!plugin?.capabilities.has("transcribe") || !model) {
        throw new Error(
            `"${provider}" writes no speech down. \`tools transcribe --price-only <file>\` lists what does.`
        );
    }

    return {
        record,
        store,
        folder,
        owner,
        timeline,
        tracks,
        provider,
        model,
        remote: plugin.kind !== "local",
        language: options.language ?? ownWordsLanguage(config, (await new MeetingsConfigStore().readWithSource()).raw),
        usual: config.global.language,
    };
}

const secondsOf = (clips: readonly Clip[]) => clips.reduce((sum, clip) => sum + clip.seconds, 0);
const allClips = ({ segments }: OwnChannels) => [...clipsOf(segments, "mic"), ...clipsOf(segments, "system")];

/** What `transcribeOwnRecording` would do. It runs no model and writes nothing. */
export async function planOwnWords(options: OwnWordsOptions): Promise<OwnWordsPlan> {
    const { record, folder, owner, tracks, provider, model, remote, language, usual } = await inputsOf(options);
    const channels = readOwnChannels(folder, tracks);
    const recorded = tracks.reduce((sum, { pieces }) => sum + pieces.reduce((all, one) => all + one.durationSec, 0), 0);
    const seconds = Math.round(channels ? secondsOf(allClips(channels)) : recorded);
    const quote = quotesFor(seconds, { provider, model }).find(
        (row) => row.mode === "batch" && speechModelMatches(row, provider, model)
    );
    const words = owner?.sourceId === "recorder" ? readOwnWords(folder) : undefined;
    const refusal = refusalOf(record, folder, tracks);
    return {
        meeting: record.id,
        title: record.title,
        provider,
        model,
        remote,
        language: language ?? usual,
        ...(language ? {} : { languageFromSound: true }),
        seconds,
        speechMeasured: channels !== undefined,
        usd: remote ? (quote?.usd ?? null) : 0,
        use: owner && owner.sourceId !== "recorder" ? "comparison" : "lines",
        ...(words
            ? {
                  replaces: {
                      model: words.model,
                      madeAt: words.madeAt,
                      lines: words.transcript.length,
                      suggestions: record.items.length,
                  },
              }
            : {}),
        ...(refusal ? { refusal } : {}),
    };
}

/** What a run made. */
export type MadeOwnWords = OwnWords & Pick<OwnWordsMade, "use" | "readSec"> & { notes: string[] };

/** What a reader of the lines has to know about them, in sentences. */
export function notesOf({ unread }: Pick<OwnWords, "unread">): string[] {
    return unread.length > 0 ? [unreadSentence(unread)] : [];
}

const LOCK_WAIT_MS = 2_000;

/**
 * Writes our own recording down. The words become the lines of the meeting when no other source owns them; else they are
 * saved for comparison and change nothing. The first run also measures where the tracks have speech.
 */
export async function transcribeOwnRecording(
    options: OwnWordsOptions & {
        signal?: AbortSignal;
        onProgress?: (doneSec: number, totalSec: number) => void;
        /** The speech is measured before the first clip, in batches. */
        onMeasured?: () => void;
        /** Tests pass fakes, so no model runs. */
        openWriter?: OpenSpeechWriter;
        listener?: Listener;
    }
): Promise<MadeOwnWords> {
    const inputs = await inputsOf(options);
    const { record, folder, tracks } = inputs;
    const refusal = refusalOf(record, folder, tracks);

    if (refusal) {
        throw new Error(refusal);
    }

    const lock = join(folder, `${CLIPS_FILE}.lock`);
    mkdirSync(dirname(lock), { recursive: true });

    try {
        return await withFileLock(lock, () => writeDown(options, inputs), {
            timeoutMs: LOCK_WAIT_MS,
            ...(options.signal ? { signal: options.signal } : {}),
        });
    } catch (error) {
        throw error instanceof LockTimeoutError
            ? new Error(`Another run writes the recording of ${record.id} down now.`, { cause: error })
            : error;
    }
}

async function writeDown(
    options: Parameters<typeof transcribeOwnRecording>[0],
    inputs: Awaited<ReturnType<typeof inputsOf>>
): Promise<MadeOwnWords> {
    const { signal, onProgress, onMeasured, listener } = options;
    const { record, folder, tracks, provider, model, usual } = inputs;
    const unread = new UnreadFiles();
    const channels = await speechOf({
        folder,
        tracks,
        unread,
        meeting: record.id,
        ...(signal ? { signal } : {}),
        ...(listener ? { listener } : {}),
        ...(onMeasured ? { onMeasured } : {}),
    });
    const reader = new ClipReader({
        folder,
        tracks,
        unread,
        model: `${provider}/${model}`,
        open: () => (options.openWriter ?? openModelWriter)({ provider, model, ...(signal ? { signal } : {}) }),
        ...(signal ? { signal } : {}),
    });
    const lines: ReturnType<typeof linesOf> = [];
    let languages: string[] = [];
    let totalSec = 0;
    let doneSec = 0;
    let readSec = 0;

    try {
        const { language: set } = inputs;
        const clips = set
            ? allClips(channels).map((clip) => ({ clip, language: set }))
            : await clipsBySound({
                  segments: channels.segments,
                  reader,
                  usual,
                  ...(signal ? { signal } : {}),
              });
        languages = [...new Set(clips.map(({ language }) => language))].sort();
        totalSec = secondsOf(clips.map(({ clip }) => clip));

        for (const { clip, language } of clips) {
            signal?.throwIfAborted();
            const { key, answer, isNew } = await reader.write(clip, language);
            lines.push(...linesOf(clip, key, answer));
            readSec += isNew ? clip.seconds : 0;
            doneSec += clip.seconds;
            onProgress?.(doneSec, totalSec);
        }
    } catch (error) {
        throw error instanceof SpeechOfflineError
            ? new Error(`${error.message} ${startAgain(record.id)}`, { cause: error })
            : error;
    } finally {
        reader.close();
    }

    const madeAt = new Date().toISOString();
    const transcript = withoutEcho(lines)
        .map(({ id, startSec, side, text }) => ({ id, startSec, ...LABELS[side], text }))
        .sort((a, b) => a.startSec - b.startSec || a.speakerId - b.speakerId);
    log.info(
        {
            meeting: record.id,
            provider,
            model,
            lines: transcript.length,
            echo: lines.length - transcript.length,
            totalSec,
            readSec,
        },
        "own recording written down"
    );

    const made = () => {
        const parts = unreadParts(tracks, unread);
        const notes = [
            ...notesOf({ unread: parts }),
            ...languageNote(inputs.language ? [] : languages, usual, record.id),
        ];
        return { transcript, model, madeAt, readSec, unread: parts, notes };
    };

    if (transcript.length === 0) {
        return { ...made(), use: "nothing" };
    }

    const file = () => {
        const parts = unreadParts(tracks, unread);
        return SafeJSON.stringify(
            {
                version: 1,
                provider,
                model,
                language: languages.join("+"),
                ...(inputs.language ? {} : { soundChoseOver: usual }),
                madeAt,
                transcript,
                ...(parts.length ? { unread: parts } : {}),
            },
            { strict: true }
        );
    };
    const use = await publish({ inputs, file, unread, lines: transcript.length, ...(signal ? { signal } : {}) });
    return { ...made(), use };
}

const startAgain = (meeting: string) => `Then start it again: ${toolCommand("meetings", "transcribe", meeting)}`;

/**
 * Where our tracks have speech. A file that the decoder refuses twice goes to `unread`: once can be a busy Mac. Any other
 * reason to hear nothing ends the run and says what to do.
 */
async function speechOf(
    options: Omit<Parameters<typeof measureOwnChannels>[0], "onUnread"> & { unread: UnreadFiles; meeting: string }
): Promise<OwnChannels> {
    const { unread, meeting, ...measure } = options;
    const again = startAgain(meeting);
    const listener = options.listener ?? new FrameModelListener();

    if (!Bun.which("ffmpeg")) {
        throw new Error(`ffmpeg is not installed, and it reads the sound. Install it: brew install ffmpeg. ${again}`);
    }

    const install = async () => {
        await listener.install?.().catch((error: unknown) => {
            throw new Error(
                `The model that finds speech is not on this Mac, and it could not be downloaded (${errorText(error)}). Connect this Mac to the internet. ${again}`,
                { cause: error }
            );
        });
    };

    let failed = new Map<string, unknown>();
    const hear = () => {
        failed = new Map();
        return measureOwnChannels({
            ...measure,
            listener,
            install,
            onUnread: (path, error) => failed.set(path, error),
        });
    };
    let channels = await hear();

    if (failed.size > 0) {
        channels = await hear();
    }

    for (const [path, error] of failed) {
        if (!unread.add(path, error)) {
            throw new Error(`The sound file ${basename(path)} was not read (${errorText(error)}). ${again}`, {
                cause: error,
            });
        }
    }

    for (const { path, heardSec } of channels?.cut ?? []) {
        unread.addCut(path, heardSec);
    }

    if (!channels) {
        throw new Error(
            `None of the ${failed.size} sound files of this recording can be read: they are damaged (${unread.problem}). If you have a copy of them, put it into ${join(options.folder, AUDIO_FOLDER)}. ${again}`
        );
    }

    return channels;
}

async function clipSamples(clip: Clip, track: TrackSound): Promise<Float32Array> {
    const samples = new Float32Array(Math.round(clip.seconds * SPEECH_RATE));

    for (const { fromSec, toSec, atSec } of clip.parts) {
        const offset = Math.round(atSec * SPEECH_RATE);
        samples.set((await track.samples(fromSec, toSec)).subarray(0, samples.length - offset), offset);
    }

    return samples;
}

function lazy<T>(make: () => T) {
    let value: T | undefined;
    return {
        get: () => {
            value ??= make();
            return value;
        },
        made: () => value,
    };
}

/** Saves the words, and makes them the lines when no other source owns them at that moment. */
async function publish(options: {
    inputs: Awaited<ReturnType<typeof inputsOf>>;
    /** Asked at the write, because a file can turn out to be unreadable until then. */
    file: () => string;
    unread: UnreadFiles;
    lines: number;
    signal?: AbortSignal;
}): Promise<OwnWordsPlan["use"]> {
    const { inputs, file, unread, signal } = options;
    const { record, store, folder, tracks, timeline, model, owner } = inputs;
    const path = join(folder, OWN_TRANSCRIPT_FILE);
    const write = (text: string) => atomicWriteFileSync(path, text);

    if (owner && owner.sourceId !== "recorder") {
        write(file());
        return "comparison";
    }

    // Before the record says that these are the lines, so the engine finds the sound of every line.
    const kept = recordSourceAudio(record);
    // A file that came back, or one that broke, changes the sound and not the placement.
    const heardTheSame = Bun.deepEquals(readOwnWords(folder)?.unread ?? [], unreadParts(tracks, unread));
    const audio =
        kept && heardTheSame && holdsPlacement(kept.path, tracks)
            ? kept
            : await writeTwoChannels({
                  folder,
                  sourceMeetingId: record.id,
                  tracks,
                  unread,
                  ...(signal ? { signal } : {}),
              });
    const people = peopleOfOwnRecording({ store, record, timelineZeroMs: timeline.zeroMs });
    const outcome: { use: OwnWordsPlan["use"] } = { use: "lines" };
    let before: string | undefined;
    await store.update(
        record.id,
        { command: "transcribe", change: `${options.lines} lines from our own recording (${model})` },
        (next) => {
            const now = sourceRefOf(next);

            if (now && now.sourceId !== "recorder") {
                outcome.use = "comparison";
                return MEETING_UNCHANGED;
            }

            const refusal = refusalOf(next, folder, tracks);

            if (refusal) {
                throw new Error(refusal);
            }

            if (now) {
                // Suggestions name lines that are gone; nobody decided one, or the words would have been refused.
                next.items = [];
            }

            next.sources.recorder = { meetingId: next.id };
            next.audio = { sources: { ...next.audio?.sources, recorder: audio } };
            next.participants = mergeParticipants(next.participants, people);

            if (next.recording) {
                // The screen text is read only when the clock is the one of the source that owns the lines.
                next.recording.clock = { source: "recorder", startedAt: timeline.clock.startedAt };
            }

            // The layout was calibrated on the lines and the sound of before.
            delete next.evidence?.channels;
        },
        {
            write: () => {
                before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
                write(file());
            },
            undo: () => {
                if (before !== undefined) {
                    write(before);
                } else if (existsSync(path)) {
                    // There was none before this run, so the file is this run's own.
                    unlinkSync(path);
                }
            },
        }
    );

    if (outcome.use === "comparison") {
        write(file());
    }

    return outcome.use;
}
