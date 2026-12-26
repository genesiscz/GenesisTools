import { isAbsolute, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { logger } from "@genesiscz/utils/logger";
import { DEFAULT_OCR_TILE_PX, OCR_READS } from "@genesiscz/utils/macos/ocr";
import { FILLER_WORDS, type FillerLists } from "@genesiscz/utils/recording-editor/transcript-cuts";
import {
    DEFAULT_NEVER_CAPTURE_QUIT_APPS,
    NEVER_CAPTURE_ACTIONS,
} from "@genesiscz/utils/screen-recorder/capture-blockers";
import { AUDIO_SOURCES, OCR_REGIONS } from "@genesiscz/utils/screen-recorder/control";
import { MICROPHONE_FOLLOWS } from "@genesiscz/utils/screen-recorder/microphone";
import { FRAME_RECORDER_IDS, type FrameRecorderId, MAX_CAPTURE_SECONDS } from "@genesiscz/utils/screen-recorder/types";
import { Storage } from "@genesiscz/utils/storage/storage";
import {
    type AbbrExpansion,
    DEFAULT_FUZZY,
    type DictionaryEntry,
    type DictionaryLevel,
    dictionaryEntrySchema,
    dictionaryLevelSchema,
    mergeDictionaries,
    type ResolvedDictionary,
} from "@genesiscz/utils/transcribe/dictionary";
import { DEFAULT_MUTED_CARRY_SEC } from "@genesiscz/utils/transcribe/evidence";
import { DEFAULT_MIN_CONFIDENCE } from "@genesiscz/utils/transcribe/terms";
import { z } from "zod";
import { MeetingsConflictError } from "./conflict";
import { DEFAULT_CHANNEL_MIN_SEPARATION } from "./energy";
import {
    addPairings,
    type PairedBy,
    type PersonRef,
    pairedPersonSchema,
    removeEntryPairings,
    removeSourcePairing,
    samePerson,
    type UnpairResult,
    withoutSelf,
} from "./people";
import { DEFAULT_POLISHED_PHRASES, POLISHED_PHRASES_BY_LANGUAGE, type PolishedLanguagePhrases } from "./polished";
import { MEETING_SOURCE_IDS, type MeetingSourceId } from "./sources";

const { log } = logger.scoped("meetings-config");

/** A project name: a folder-safe word, so it can name a folder and a CLI argument. */
export const projectNameSchema = z
    .string()
    .regex(
        /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u,
        "a project name is letters, digits, '_', '.' and '-', starting with a letter or digit"
    );

const strings = z.array(z.string().trim().min(1)).default([]);

/** The config shape this code writes. Reads migrate in memory; explicit edits persist the current shape. */
export const MEETINGS_CONFIG_VERSION = 8;

/**
 * How a meeting finds its project, by the facts every meeting has: its calendar entry, its title and its people. A
 * source's own facts (Wispr folders) sit in `sources.<id>.match`.
 */
const projectMatchSchema = z.object({
    /** Apple Calendar names: an entry in one of them puts the meeting in this project. */
    calendar: z.object({ calendars: strings }).optional(),
    /** Words of the meeting title (version 2 kept them as `calendar.titles`). */
    title: z.object({ words: strings }).optional(),
    /** People paired with this project, each with the sources that paired them. One person can be in several projects. */
    people: z.array(pairedPersonSchema).default([]),
});

/**
 * The engine modes of `tools meetings` (`src/meetings/lib/engine/modes/`, whose table must name each one). A project
 * or a meeting may save one, and every command that plans a meeting resolves it the same way.
 */
export const MEETINGS_MODES = ["legacy", "guarded", "automatic", "three-pass"] as const;
export type MeetingsModeName = (typeof MEETINGS_MODES)[number];
export const meetingsModeSchema = z.enum(MEETINGS_MODES);

/** Which witness names voices from the words that were said: none, local rules, or the rules and then a model. */
export const WORDS_WITNESSES = ["off", "rules", "model"] as const;
export type WordsWitnessName = (typeof WORDS_WITNESSES)[number];
/** Whether a line that a room speaker and a call speaker share is shown cut in two. */
export const CUT_LINES = ["on", "off"] as const;
export type CutLines = (typeof CUT_LINES)[number];
/** Where a model call of meetings runs: in this process on the owner's accounts, or on a server. */
export const MODEL_RUNS = ["here", "server"] as const;
export type ModelRuns = (typeof MODEL_RUNS)[number];
/** What the file of a model call keeps: every text, or only the facts around them. */
export const MODEL_LOGS = ["full", "off"] as const;
export type ModelLog = (typeof MODEL_LOGS)[number];

/**
 * Saved as text and read by the resolvers (`src/meetings/lib/models/settings.ts`), which know each value, its default
 * and what an unknown one means. An enum here would refuse the whole config over a value a newer build wrote.
 */
const savedChoice = z.string().trim().min(1).optional();
/** `global.words` and `projects.<name>.words`: which witness runs, and whether the recorder's words cut a line. */
const wordsSchema = z.object({ witness: savedChoice, cutLines: savedChoice });
/** `global.models` and `projects.<name>.models`: what any model call of meetings needs. A project overrides each key alone. */
const modelsSchema = z.object({
    access: savedChoice,
    /** `auto`, or the id of an account in the AI config. */
    account: savedChoice,
    /** A model id; unset, the account's own default. */
    name: savedChoice,
    runs: savedChoice,
    log: savedChoice,
});

/** What the engine does by itself once a recording ended: `guess` writes suggested items, `off` does nothing. */
export const ENGINE_AFTER_RECORDING = ["guess", "off"] as const;
/** Whether that run waits for the power adapter (`wait`) or also runs on battery (`run`). */
export const ENGINE_ON_BATTERY = ["wait", "run"] as const;
/** What the engine does by itself after a person said who speaks: `guess` guesses the other lines again, `off` nothing. */
export const ENGINE_AFTER_ANSWERS = ["guess", "off"] as const;
/** What the engine does by itself in the other meetings of a person whose voice samples changed: `guess` or `off`. */
export const ENGINE_OTHER_MEETINGS = ["guess", "off"] as const;
/** What the engine does by itself after `finish` in automatic mode: `summary` asks a model for one, `off` does nothing. */
export const ENGINE_AFTER_FINISH = ["off", "summary"] as const;

/**
 * What the engine does by itself. `global.engine` and `projects.<name>.engine` hold the same keys, every one
 * optional: `resolveEngineRun` (src/meetings/lib/engine-jobs/setting.ts) holds the defaults and the order. Saved as
 * text, because an enum here would refuse the whole config over a value a newer build wrote.
 */
const engineRunSchema = z.object({
    afterRecording: z.string().trim().min(1).optional(),
    onBattery: z.string().trim().min(1).optional(),
    afterAnswers: z.string().trim().min(1).optional(),
    otherMeetings: z.string().trim().min(1).optional(),
    afterFinish: z.string().trim().min(1).optional(),
});

/**
 * Whether a meeting's whole voices teach a voice guess in other meetings (`meetings.voices.wholeVoices`, a project's own
 * value in `projects.<name>.voices.wholeVoices`):
 * - `off`: never;
 * - `answers`: the voice group that a person's answer names, 30 seconds of speech or more.
 *
 * Unset, only the answers teach one that nothing else carries on: in a meeting without a project, which saves no voice
 * sample, and about a voice that several meetings have (`VOICE_UNKNOWN_ASKS`).
 */
export const WHOLE_VOICE_SOURCES = ["off", "answers"] as const;
export type WholeVoiceSource = (typeof WHOLE_VOICE_SOURCES)[number];

/**
 * What the facts of a meeting itself may do with a voice (`meetings.voices.witnesses`): who the call window marks, who was
 * there, who sits at the microphone.
 * - `off`: they name nobody. The call's display and the transcript's own names still give guesses that ask.
 * - `name`: they name voices of their own meeting.
 * - `teach`: such a voice also helps to guess in the other meetings.
 */
export const VOICE_WITNESS_USES = ["off", "name", "teach"] as const;
export type VoiceWitnessUse = (typeof VOICE_WITNESS_USES)[number];

/**
 * How the meetings ask about one voice that nobody named and that speaks in several of them (`meetings.voices.unknown`):
 * - `once`: one meeting asks, and the others wait for its answer.
 * - `each`: every meeting asks for itself.
 */
export const VOICE_UNKNOWN_ASKS = ["once", "each"] as const;
export type VoiceUnknownAsks = (typeof VOICE_UNKNOWN_ASKS)[number];

const projectSchema = z.object({
    dictionary: dictionaryLevelSchema.optional(),
    /** This project's own answer to `global.engine`; a key left out follows the global one. */
    engine: engineRunSchema.optional(),
    /** The engine mode of this project's meetings. A meeting's own `mode` wins; unset, each command keeps its default. */
    mode: meetingsModeSchema.optional(),
    words: wordsSchema.optional(),
    models: modelsSchema.optional(),
    match: projectMatchSchema.optional(),
    /** This project's own answer to `meetings.voices.wholeVoices`; unset follows the one for every project. */
    voices: z.object({ wholeVoices: z.enum(WHOLE_VOICE_SOURCES).optional() }).optional(),
    /** Labels a meeting of this project can carry, to group meetings finer than a project (shop: "Checkout 2.0"). */
    labels: strings,
    /** Where `meetings export` writes this project's polished meeting notes (a vault folder). Unset: it asks. */
    export: z.object({ folder: z.string().trim().min(1) }).optional(),
});

export const DISPLAY_POLICIES = ["all", "follow-focus", "main"] as const;
/** Which displays the recorder records: every connected one, the one with the focused window, the main one, or an index. */
export const displayPolicySchema = z.union([z.enum(DISPLAY_POLICIES), z.number().int().nonnegative()]);
export type DisplayPolicy = z.infer<typeof displayPolicySchema>;

/** Keys only GenesisTools' own ScreenCaptureKit recorder reads. Unset keeps ax-tool's own value. */
const nativeRecorderSchema = z.object({
    /** How long the screen must stay still before a change counts as settled, in milliseconds. */
    quietMs: z.number().int().min(0).max(10_000).optional(),
    /** A frame at least this often while nothing changes. */
    heartbeatSec: z.number().positive().optional(),
    /** The most megabytes of frames one capture writes. */
    maxMb: z.number().positive().optional(),
    /**
     * Sound beside the frames, as `.m4a` files in the meeting's `audio/`: the microphone and the system sound by
     * default, so every meeting keeps its own sound; without a microphone grant the recording keeps the system sound.
     */
    audio: z
        .object({
            sources: z.array(z.enum(AUDIO_SOURCES)).default(["mic", "system"]),
            /**
             * `pieces`: sound inside screen pieces; sound between two pieces can be missing;
             * `session`: one more native process, with 60-second sound files.
             */
            mode: z.enum(["pieces", "session"]).default("session"),
            /** The microphone's device UID (`ax-tool audio-devices`), which wins while it is there; unset follows `follow`. */
            micDevice: z.string().optional(),
            /**
             * The microphone while the recording runs (`mode: session`). `call`: the one the call app has open, else the
             * default input; `system`: the default input; `off`: the one of the start. A device that goes away is
             * replaced in each case. A Bluetooth microphone that no other app uses is never opened, because that
             * switches the headphones to the poor telephone sound.
             */
            follow: z.enum(MICROPHONE_FOLLOWS).default("call"),
        })
        .prefault({}),
    /**
     * A display with a never-capture window (HazeOver's dimmer): every capture stream there makes WindowServer draw
     * every window again. `fallback` takes screenshots on such a display and the system sound through the audio tap;
     * `quit` quits the apps of `quitApps` (bundle ids) at the start and, with `relaunch`, starts them again at the end,
     * and the rest get the fallback; `ignore` streams as before and only names the apps.
     */
    neverCapture: z
        .object({
            action: z.enum(NEVER_CAPTURE_ACTIONS).default("fallback"),
            quitApps: z.array(z.string().trim().min(1)).default([...DEFAULT_NEVER_CAPTURE_QUIT_APPS]),
            relaunch: z.boolean().default(true),
        })
        .prefault({}),
});

export type NeverCaptureSettings = z.infer<typeof nativeRecorderSchema>["neverCapture"];

/** Peekaboo reads only the shared capture policy. */
const peekabooRecorderSchema = z.object({});

/** One block per frame recorder, holding only the keys that recorder reads. */
const recordersSchema = z.object({
    native: nativeRecorderSchema.prefault({}),
    peekaboo: peekabooRecorderSchema.prefault({}),
}) satisfies z.ZodType<Record<FrameRecorderId, object>>;

/** The capture policy every recorder follows, the recorder that runs, and each recorder's own keys. */
/** Which notices a recording that keeps trying after failed captures posts (`capture.failureNotices`). */
export const CAPTURE_FAILURE_NOTICES = ["failing-and-recovered", "failing", "off"] as const;
export type CaptureFailureNotices = (typeof CAPTURE_FAILURE_NOTICES)[number];

/** What a recording does when it hears the person at this Mac far quieter than before (`capture.quietMicrophone`). */
export const QUIET_MICROPHONE_ACTIONS = ["notify", "store", "off"] as const;
export type QuietMicrophoneAction = (typeof QUIET_MICROPHONE_ACTIONS)[number];

const captureSchema = z.object({
    soundWithoutScreen: z.boolean().default(true),
    levels: z
        .object({
            enabled: z.boolean().default(true),
            intervalSec: z.number().int().min(1).max(3600).default(30),
        })
        .prefault({}),
    /** The frame recorder: GenesisTools' own ScreenCaptureKit recorder (`native`) or `peekaboo`. */
    backend: z.enum(FRAME_RECORDER_IDS).default("native"),
    /**
     * Which displays a recording records. `follow-focus` records one display, the one with the focused window, and
     * moves with the focus; `all` records every connected display at once, one capture each.
     */
    displays: displayPolicySchema.default("follow-focus"),
    /**
     * A recording runs in pieces of this many seconds: a piece's frames, OCR rows and sound are saved when it ends,
     * and the displays are read again. With an ax-tool that keeps its stream across pieces (`--until-stop`) a piece
     * ends without a stream stop; with an older one every piece is a capture of its own.
     */
    pieceSec: z.number().int().min(5).max(MAX_CAPTURE_SECONDS).default(30),
    /** Frames per second while the screen changes. */
    activeFps: z.number().positive().default(1),
    /** Frames per second while it does not. */
    idleFps: z.number().positive().default(0.1),
    /** The share of the screen that must change for a new frame (0 to 1). */
    threshold: z.number().min(0).max(1).default(0.02),
    /** How the kept frames are read by OCR. Tile reads improve small-text recall on wide displays. */
    ocr: z
        .object({
            /** The OCR-only change threshold (0 to 1): a kept frame that changed less keeps the previous frame's text. */
            threshold: z.number().min(0).max(1).default(0),
            /** A kept frame whose changed area holds no text, now or before, keeps the previous frame's text. */
            skipTextless: z.boolean().default(false),
            /** `frame` reads each kept frame whole; `changed` reads only its changed area and keeps the rest. */
            region: z.enum(OCR_REGIONS).default("frame"),
            /** Whole-frame reads or overlapping region tiles without language correction. */
            read: z.enum(OCR_READS).default("tiles"),
            /** The longest side of one tile in frame pixels: smaller tiles read smaller text and cost more CPU. */
            tilePx: z.number().int().min(256).max(8192).default(DEFAULT_OCR_TILE_PX),
        })
        .prefault({}),
    jpegQuality: z.number().min(0.1).max(1).default(0.75),
    /** The longest side of a frame in pixels. Smaller text than this keeps is lost to OCR on a large display. */
    resolutionCap: z.number().int().min(640).max(8192).default(2880),
    /**
     * The watcher moves a meeting's pictures (`frames/` and the editor files made from them) to the trash this many
     * days after its newest capture file. The screen text (`ocr.jsonl`), the frame list (`frames.jsonl`) and the
     * meeting record stay, and so does the picture of a frame whose OCR is missing, failed or blank. The recorded sound follows `audioRetentionDays`.
     */
    retentionDays: z.number().int().positive().default(365),
    /**
     * The recorded sound (`audio/`, `audio.jsonl`) is kept this many days after the meeting's newest capture file.
     * Unset: the recorded sound is kept for ever.
     */
    audioRetentionDays: z.number().int().positive().optional(),
    /**
     * Once a meeting's recorder stopped and every kept frame has its OCR row, the watcher encodes the frames as WebP
     * (cwebp, `brew install webp`) and removes the JPEGs. A frame keeps its size in pixels, because the OCR boxes
     * are counted in them; only the quality drops until the file fits `maxKb`. The pass waits for the OCR because a
     * read of the smaller picture loses words (see the README), and a later `ocr --retry-failed` reads that picture.
     */
    frameCompression: z
        .object({
            enabled: z.boolean().default(true),
            /** The size target of a frame in KB (1 KB = 1,000 bytes); one larger even at the lowest quality stays larger. */
            maxKb: z.number().int().min(20).max(10_000).default(400),
            /** The highest cwebp quality tried (10 to 100). */
            quality: z.number().int().min(10).max(100).default(80),
            /** The pass waits this many minutes after the meeting's newest capture file. */
            afterMinutes: z.number().int().min(0).max(525_600).default(60),
            /**
             * cwebp's -sharp_yuv: sharper edges of coloured text for twice the encode time. Off: a reread of the WebP
             * found 87.1% of the JPEG's words without it and 87.3% with it (24 frames of 24 meetings, 2026-12-17).
             */
            sharpYuv: z.boolean().default(false),
            /**
             * cwebp's -m: 0 is the fastest, 6 the smallest. 1: half the encode time of cwebp's own 4 and files about 15%
             * larger; a reread found 89.4% of the JPEG's words, against 89.6% at 4 (24 frames, 2026-12-17).
             */
            method: z.number().int().min(0).max(6).default(1),
            /**
             * A frame kept for a plain change takes the picture of the last frame of its display that keeps its own (an
             * APFS clone, no new bytes) while the change since that frame stays under this many percent. Its rows and
             * its OCR text stay. 0: every frame keeps its own picture.
             */
            siblingPercent: z.number().min(0).max(100).default(10),
        })
        .prefault({}),
    /**
     * The notices of a capture that keeps failing while the recording goes on trying (an ax-tool being rebuilt, a
     * timeout): `failing-and-recovered` says when it starts failing and when it records again, `failing` only the first,
     * `off` neither. A recording that stops (a refused permission) always says so.
     */
    failureNotices: z.enum(CAPTURE_FAILURE_NOTICES).default("failing-and-recovered"),
    /**
     * Speech at the microphone that stays 20 dB or more under its own usual level for two minutes: `notify` stores the
     * span and posts one silent notification for a recording, `store` only stores it, `off` does not look.
     */
    quietMicrophone: z.enum(QUIET_MICROPHONE_ACTIONS).default("notify"),
    recorders: recordersSchema.prefault({}),
});

/** The keys every transcript source has: how its own facts match a project, and what `dictionary suggest` skips. */
const sourceBaseShape = {
    /** Per project, the source's folders that put a meeting in it (`sources.wisprflow.match.work.folders`). */
    match: z.record(projectNameSchema, z.object({ folders: strings })).default({}),
    suggest: z.object({ ignore: strings }).prefault({}),
    /** Start a recording when the source sees a meeting run. Off by default. */
    autoRecord: z
        .object({
            enabled: z.boolean().default(false),
            /**
             * A recording is live while its live transcript changed this recently; this only starts a recording. One
             * stops when the source ends the meeting, never on silence (an older file's `stopAfterSilenceSec` is ignored).
             */
            liveWithinSec: z.number().int().positive().default(30),
            /** Post a notification when a recording starts by itself. */
            notify: z.boolean().default(true),
            /** Seconds before warning about paused screen capture while the source is live. Zero disables it. */
            pauseReminderSec: z.number().int().nonnegative().optional(),
            /** Keep a permission warning in the widget while this source records automatically. */
            permissionCard: z.boolean().default(true),
        })
        .prefault({}),
};

/** Wispr Flow's block. */
const wisprflowSourceSchema = z.object({
    ...sourceBaseShape,
    /** Preserve completed local source audio independently of screen capture. */
    preserveAudio: z.boolean().default(true),
});

/** The block of our own recorder as a source. Its sound is in the meeting folder already, so nothing preserves it. */
const recorderSourceSchema = z.object({
    ...sourceBaseShape,
    /** While a recording runs, read who the call's window shows as speaking and who is muted. */
    observe: z
        .object({
            enabled: z.boolean().default(true),
            /** Milliseconds between two reads. */
            everyMs: z.number().int().min(200).max(60_000).default(1000),
            /**
             * Keep a few trees of the call window with every text replaced, so a mark that was not read can be found
             * after the call. No default here, as for `words` below; it is on (own-recording/setting.ts).
             */
            keepShape: z.boolean().optional(),
        })
        .prefault({}),
    /**
     * The transcript of a recording that no other source wrote down. No default is filled in here: a new default is
     * another config for every review that waits for an answer, and starts it again. The defaults are in
     * src/meetings/lib/own-recording/setting.ts. Text and no enum, as in `engineRunSchema`.
     */
    words: z
        .object({
            /** `when-missing` or `off`. */
            afterRecording: z.string().trim().min(1).optional(),
            /**
             * What is spoken: a code such as `cs`, or `auto` for each clip alone. Absent: `global.language` when the file
             * names it, else what several clips of the recording sound like (own-recording/language.ts).
             */
            language: z
                .string()
                .regex(/^(?:[a-z]{2,3}|auto)$/)
                .optional(),
        })
        .optional(),
});

/** What a recording without a transcript of another source gets by itself (`sources.recorder.words.afterRecording`). */
export const OWN_WORDS_AFTER_RECORDING = ["when-missing", "off"] as const;

/** One block per transcript source. A new source is one entry here (MEETING_SOURCE_IDS) and one implementation. */
const sourcesSchema = z.object({
    wisprflow: wisprflowSourceSchema.prefault({}),
    recorder: recorderSourceSchema.prefault({}),
}) satisfies z.ZodType<Record<MeetingSourceId, object>>;

export type SourceSettings = z.infer<typeof wisprflowSourceSchema>;

/** Which source is asked first for a fact that several can give; the next ones fill only the gaps it leaves. */
const sourcePreferenceSchema = z.array(z.enum(MEETING_SOURCE_IDS)).default(["wisprflow", "recorder"]);

/** Whether a copy of the source's finished recording is kept in the meeting folder. */
export function preservesSourceAudio(config: MeetingsConfig, source: MeetingSourceId): boolean {
    const settings = config.sources[source];
    return "preserveAudio" in settings && settings.preserveAudio;
}

/** The players `tools meetings play` can start at a time, in the order it tries them. */
export const MEETING_PLAYERS = ["vlc", "ffplay"] as const;

/** Which recorded track a clip plays (`global.playback.tracks`). */
export const PLAYBACK_TRACKS = ["best", "source"] as const;

/** How the voice pass is scheduled (`speakerLabels.voice.compute.priority`). */
export const VOICE_COMPUTE_PRIORITIES = ["normal", "background"] as const;
export type VoiceComputePriority = (typeof VOICE_COMPUTE_PRIORITIES)[number];

/** The most voice worker processes one pass may start. */
export const MAX_VOICE_WORKERS = 16;
export type PlaybackTracks = (typeof PLAYBACK_TRACKS)[number];

/** The players `tools meetings listen` can play a cut clip with, in the order it tries them. */
export const LISTEN_PLAYERS = ["afplay", "vlc", "ffplay"] as const;

/**
 * How `play --window` (and a play link) reaches the Meetings window: `open` opens it on the meeting when none runs,
 * `running` uses only a running window and plays in `listen.player` while none runs.
 */
export const WINDOW_PLAY_MODES = ["open", "running"] as const;
export type WindowPlayMode = (typeof WINDOW_PLAY_MODES)[number];

/**
 * Whether a Moment sent to the Meetings window takes the keyboard: `keep` shows the window in front and leaves the
 * keyboard with the app in use, so a key typed there (⌘Q, ⌘W) never lands in the window; `take` makes the Meetings
 * window the active app.
 */
export const WINDOW_PLAY_FOCUS = ["keep", "take"] as const;
export type WindowPlayFocus = (typeof WINDOW_PLAY_FOCUS)[number];

/** The tone's sound when nothing else is set: a short 880 Hz sine, quieter than speech. */
export const DEFAULT_TONE_SOUND = { hz: 880, sec: 0.15, volume: 0.6 } as const;

/** A tone longer than this is cut to it: a tone marks a spot, it is not a second sound to listen to. */
export const TONE_MAX_SEC = 2;

/** Where a named tone's sound comes from: a sine of `hz` for `sec`, or a sound file. */
export type TonePresetSound = { kind: "sine"; hz: number; sec: number } | { kind: "file"; path: string };

/** A preset of one of the alert sounds every Mac keeps in /System/Library/Sounds, at the default volume. */
function macAlertSound(name: string): { label: string; volume: number; sound: TonePresetSound } {
    return {
        label: name,
        volume: DEFAULT_TONE_SOUND.volume,
        sound: { kind: "file", path: `/System/Library/Sounds/${name}.aiff` },
    };
}

/**
 * The named tones a sound picker offers (decision 8): three sines, and the Mac's alert sounds. `beep` is the default
 * sine. A preset plays at its own `volume` unless the setting names one; the sines are the Meetings window's presets
 * (Beep, Soft, Click).
 */
export const TONE_PRESETS = {
    beep: {
        label: "Beep",
        volume: DEFAULT_TONE_SOUND.volume,
        sound: { kind: "sine", hz: DEFAULT_TONE_SOUND.hz, sec: DEFAULT_TONE_SOUND.sec },
    },
    soft: { label: "Soft", volume: 0.35, sound: { kind: "sine", hz: 523, sec: 0.3 } },
    click: { label: "Click", volume: 0.7, sound: { kind: "sine", hz: 2000, sec: 0.03 } },
    tink: macAlertSound("Tink"),
    pop: macAlertSound("Pop"),
    ping: macAlertSound("Ping"),
    glass: macAlertSound("Glass"),
    purr: macAlertSound("Purr"),
    bottle: macAlertSound("Bottle"),
    morse: macAlertSound("Morse"),
    frog: macAlertSound("Frog"),
    funk: macAlertSound("Funk"),
    hero: macAlertSound("Hero"),
    blow: macAlertSound("Blow"),
    basso: macAlertSound("Basso"),
    submarine: macAlertSound("Submarine"),
    sosumi: macAlertSound("Sosumi"),
} as const satisfies Record<string, { label: string; volume: number; sound: TonePresetSound }>;
export type TonePresetName = keyof typeof TONE_PRESETS;
export const TONE_PRESET_NAMES = Object.keys(TONE_PRESETS) as [TonePresetName, ...TonePresetName[]];

const toneVolume = z.number().min(0).max(1).default(DEFAULT_TONE_SOUND.volume);

/**
 * What the tone sounds like (version 5 added the file and the preset): a sound file at `volume`, a named preset at
 * `volume` (else the preset's own), or a sine of `hz`, `sec` long, at `volume` (1 is the speech's level). The sine is
 * version 4's shape, so a version 4 file reads as it is.
 */
export const toneSoundSettingSchema = z
    .union(
        [
            z
                .object({
                    /** An absolute path to a sound ffmpeg reads (wav, aiff, mp3, m4a); cut to `TONE_MAX_SEC`. */
                    file: z.string().trim().min(1),
                    volume: toneVolume,
                })
                .strict(),
            // A preset without a volume plays at the preset's own (`TONE_PRESETS[name].volume`). The name is a soft
            // check first, so a misspelt one reads as the union's sentence with the names, not as an unknown key.
            z
                .object({
                    preset: z
                        .string()
                        .refine((name) => Object.hasOwn(TONE_PRESETS, name))
                        .pipe(z.enum(TONE_PRESET_NAMES)),
                    volume: z.number().min(0).max(1).optional(),
                })
                .strict(),
            // Strict, as the other two: a misspelt preset or a sine key beside a preset is refused, never read as the beep.
            z
                .object({
                    hz: z.number().min(50).max(8000).default(DEFAULT_TONE_SOUND.hz),
                    sec: z.number().min(0.02).max(TONE_MAX_SEC).default(DEFAULT_TONE_SOUND.sec),
                    volume: toneVolume,
                })
                .strict(),
        ],
        {
            error: `a tone's sound is { hz, sec, volume }, { preset, volume } with a preset of ${TONE_PRESET_NAMES.join(", ")}, or { file, volume } with an absolute path`,
        }
    )
    // Checked after the union, so a relative path reads as its own sentence instead of the union's "Invalid input".
    .superRefine((setting, context) => {
        if ("file" in setting && !isAbsolute(setting.file) && !win32.isAbsolute(setting.file)) {
            context.addIssue({
                code: "custom",
                path: ["file"],
                message: `the tone's sound file needs an absolute path, not ${setting.file}`,
            });
        }
    });
export type ToneSoundSetting = z.output<typeof toneSoundSettingSchema>;

/**
 * The short tone a Moment's clip carries just before its asked spot (the heard words of a term, the start of a voice),
 * so the listener knows what the question is about. The terminal and the Meetings window both hear it.
 */
const toneSchema = z.object({
    enabled: z.boolean().default(true),
    /** How long before the asked spot the tone sounds (version 3 kept it as `beepLeadSec`). */
    leadSec: z.number().min(0).max(3).default(0.4),
    sound: toneSoundSettingSchema.prefault({}),
    /** A missing or unreadable tone file may use a beep, with a notice, or stop the clip. */
    onMissing: z.enum(["beep", "error"]).default("beep"),
});
export type ToneSettings = z.infer<typeof toneSchema>;

const listenSchema = z.object({
    /** Plays the cut clip; a clip needs no seeking, so macOS's own afplay is enough. */
    player: z.enum(LISTEN_PLAYERS).default("afplay"),
    /**
     * Seconds of audio before a question's range (version 4 kept one `padSec` for both sides). No default: the first
     * `listen` asks and saves both sides; with one side set, the other is the same.
     */
    padBeforeSec: z.number().min(0).max(60).optional(),
    /** Seconds of audio after it. */
    padAfterSec: z.number().min(0).max(60).optional(),
    /** Questions one `listen` round asks at most; the next round asks the rest. */
    roundCap: z.number().int().min(1).max(500).default(12),
    /** A question under this priority is not worth a person's time; it stays a marked suggestion. */
    minPriority: z.number().min(0).default(0.5),
    /** Seconds between showing a question and playing its clip, so the question is read before the audio starts. */
    delaySec: z.number().min(0).max(10).default(2),
    /** The tone before the asked spot (version 3 kept `beep` and `beepLeadSec` flat here). */
    tone: toneSchema.prefault({}),
    /** Plays the clip again each time it ends, until the question is answered, so it can be heard while typing. */
    repeat: z
        .object({
            enabled: z.boolean().default(true),
            /** The pause between two plays of a repeated clip. */
            gapSec: z.number().min(0).max(10).default(1),
        })
        .prefault({}),
    /**
     * The longest stretch a Moment of an item or a speaker's turn plays: a longer one plays its first this many seconds
     * and its label says so. A longer speaker question plays a part this long around the line it asks about. A range or
     * a selection the caller bounds itself is not capped.
     */
    longestClipSec: z.number().min(1).max(600).default(30),
});

const playbackSchema = z.object({
    /** Which player opens a meeting's audio at a moment; the other is the fallback when it is missing. */
    player: z.enum(MEETING_PLAYERS).default("vlc"),
    /** Start this many seconds before the asked time, so the sentence is heard from its start. */
    beforeSec: z.number().min(0).max(60).default(5),
    /**
     * Which recorded track a clip plays: `best` picks the clearest track of the seat (the recorder's own microphone
     * track when it was kept), `source` always plays the transcript source's own audio.
     */
    tracks: z.enum(PLAYBACK_TRACKS).default("best"),
    listen: listenSchema.prefault({}),
    /** A Moment sent to the Meetings window (`play --window`, a play link). */
    window: z
        .object({
            mode: z.enum(WINDOW_PLAY_MODES).default("open"),
            focus: z.enum(WINDOW_PLAY_FOCUS).default("keep"),
        })
        .prefault({}),
});

export const DEFAULT_APPLY_ABOVE = 0.7;

/**
 * How findings that agree on a line's speaker combine (`speakerLabels.fusion.mode`). `independent`: findings that
 * rest on different evidence add up by noisy-OR. `off`: each finding keeps its own confidence.
 */
export const SPEAKER_FUSION_MODES = ["independent", "off"] as const;
export type SpeakerFusionMode = (typeof SPEAKER_FUSION_MODES)[number];
export const DEFAULT_SPEAKER_FUSION: SpeakerFusionMode = "independent";
/** The lead a voice match needs over its rival to count as agreement (`speakerLabels.fusion.voiceMargin`). */
export const DEFAULT_FUSION_VOICE_MARGIN = 0.15;

/**
 * When a pass sets aside a seat name that the calibrated audio no longer puts on that seat
 * (`speakerLabels.seat.retire`). `calibration`: always. `contradicted`: only when something else on the line names
 * another person.
 */
export const SEAT_RETIRE_MODES = ["calibration", "contradicted"] as const;
export type SeatRetireMode = (typeof SEAT_RETIRE_MODES)[number];
export const DEFAULT_SEAT_RETIRE: SeatRetireMode = "calibration";

/**
 * The speaker labelers and their keys, one block per labeler (the axis is the labeler: a new labeler is one more
 * block). `seat` names a line by the seat it was heard on, `voice` by compatible samples in the voice library.
 * `fusion` is not a labeler: it says how the findings of the labelers, the rules and an agent combine on one line.
 */
const speakerLabelsSchema = z.object({
    /** Minimum difference in median left-channel share between tagged mic and call audio. */
    channels: z
        .object({ minSeparation: z.number().min(0).max(1).default(DEFAULT_CHANNEL_MIN_SEPARATION) })
        .prefault({}),
    seat: z
        .object({
            enabled: z.boolean().default(true),
            /** Distinct meetings with a roster join at the same room microphone before asking the owner. */
            deviceOfferMinMeetings: z.number().int().positive().default(2),
            /**
             * A seat name written before the audio was calibrated can sit on a line that the calibrated share now
             * puts on the other seat. `calibration` sets that name aside on the share alone, and the line waits for
             * another answer. `contradicted` sets it aside only when another range or the speaking indicator names
             * someone else on the line, and keeps the name otherwise. Measured 2026-11-25 on the lines people decided:
             * the truth set holds no such line, and the historical table says a line under half on the microphone was
             * the user on 5 % of lines, so `calibration` is the default.
             */
            retire: z.enum(SEAT_RETIRE_MODES).default(DEFAULT_SEAT_RETIRE),
        })
        .prefault({}),
    fusion: z
        .object({
            /**
             * `independent`: findings that name the same person on a line and rest on different evidence (the
             * audio levels behind the seat and the channel rules, a voice match that had a rival to compare, the
             * platform's own readings, the transcript's words, an agent's statement) combine into one confidence,
             * `1 - (1 - a)(1 - b)`, so two agreeing 0.6 findings show the name plainly. Findings from the same
             * evidence never add up, a voice match with no rival adds nothing, and a finding for another person
             * leaves the mark. `off`: each finding keeps its own confidence, as before 2026-11-25.
             */
            mode: z.enum(SPEAKER_FUSION_MODES).default(DEFAULT_SPEAKER_FUSION),
            /**
             * The lead (cosine) a voice match needs over its rival before it counts as agreement with another
             * finding. Higher than the naming gate's margin (`voice.gate.margin`): on the lines people decided, every
             * agreeing voice match with a lead of 0.16 or more was right (19 lines), and one with 0.12 named a person
             * who never spoke.
             */
            voiceMargin: z.number().min(0).max(1).default(DEFAULT_FUSION_VOICE_MARGIN),
        })
        .prefault({}),
    voice: z
        .object({
            enabled: z.boolean().default(true),
            /** The samples prediction may consult. Browsing and corrections carry their own scope. */
            sampleScope: z.enum(["all", "project"]).default("all"),
            /** Collect the voice support receipts that a private review of stale suggestions needs. Applying one still needs a person. */
            prepareCorrectionDrafts: z.boolean().default(false),
            /** Seat preview's limit on opposite-side matches as a fraction of the stronger side's count. */
            seatOppositeShare: z.number().min(0).max(0.5).default(0.1),
            /** Mean cosine below which a sample is offered for human review. */
            outlierBelow: z.number().min(-1).max(1).default(0.5),
            /**
             * Also score a line that the seat gives to its only person against that person's saved samples, and keep
             * a match as the voice's support beside the seat's name. The seat's confidence stays its own. Off: the
             * voice only checks such a line for a stranger.
             */
            supportOnSeatLines: z.boolean().default(true),
            /**
             * A remote person with no voice sample (or too few to share a seat) whom the call's speaking indicator never
             * shows speaking in the whole meeting is no possible speaker of a line: they hold no line back for a sample
             * (`unsampled-present`, `few-samples`), raise no line to `gate.unsampledScore`, and are never offered by
             * exclusion. It applies only in a meeting where the indicator shows at least one other remote person
             * speaking; a meeting without such reads is named as before, and so is a person shown speaking even once.
             * Off: every present person without a sample holds the line back.
             */
            skipUnsampledNeverSpeaking: z.boolean().default(true),
            /** When a voice match is good enough to name a line (cosine scores, 0 to 1). */
            gate: z
                .object({
                    /** The lowest score that names a person. */
                    score: z.number().min(0).max(1).default(0.45),
                    /** The lead the best person needs over the next one. */
                    margin: z.number().min(0).max(1).default(0.1),
                    /** The lowest score when only one person of the meeting has a sample (no rival to compare). */
                    loneScore: z.number().min(0).max(1).default(0.7),
                    /** The lowest score while a person with no sample is in the meeting. */
                    unsampledScore: z.number().min(0).max(1).default(0.55),
                    /** Under this score a line on a seat of one person does not sound like that person. */
                    strangerScore: z.number().min(0).max(1).default(0.3),
                })
                .prefault({}),
            /** Offer the only unsampled seat-mate for review when the enrolled voices are clearly different. */
            exclusion: z
                .object({
                    enabled: z.boolean().default(true),
                    /** Leave 0.15 cosine below the ordinary match threshold so borderline matches stay undecided. */
                    margin: z.number().min(0).max(2).default(0.15),
                    /** Below the default 0.70 apply threshold. The pass also respects a lower configured threshold. */
                    maxConfidence: z.number().min(0).max(1).default(0.69),
                    /** Require three lines in the same stay so an isolated sound cannot name someone. */
                    minLines: z.number().int().min(1).default(3),
                    /** Mean cosine to the group's centroid. Even two equally represented orthogonal voices fail 0.82. */
                    coherence: z.number().min(0).max(1).default(0.82),
                })
                .prefault({}),
            /** A line shorter than this many seconds is not named by voice: too little sound to compare. */
            minSeconds: z.number().min(0).max(60).default(1.5),
            /**
             * When the voice chooses between three or more people at one seat, a person with fewer prints than this on
             * the line's seat and track (saved samples and the lines confirmed in the meeting) takes no part: one print
             * cannot tell their voice from the others'. Their lines wait for more samples (`few-samples`), as for a
             * person with none.
             */
            minSamples: z.number().int().min(1).max(50).default(2),
            /** How the voice pass (decoding the sound and embedding each line) runs on this Mac. */
            compute: z
                .object({
                    /**
                     * `normal`: the pass runs at normal priority on the fast cores, done soonest (about 90 CPU s for
                     * a one-hour meeting, measured 2026-11-18). `background`: it yields to everything else and runs on
                     * the efficiency cores, so the Mac stays quiet, but it takes many times longer and more CPU
                     * seconds (251 CPU s and 32 minutes for the same meeting under load).
                     */
                    priority: z.enum(VOICE_COMPUTE_PRIORITIES).default("normal"),
                    /**
                     * Worker processes that embed lines side by side. `auto` takes what is free when the pass starts:
                     * the idle cores of a one-second CPU sample, no more than the performance cores, at least one and
                     * at most four (`voiceWorkerCount`).
                     */
                    workers: z
                        .union([z.literal("auto"), z.number().int().min(1).max(MAX_VOICE_WORKERS)])
                        .default("auto"),
                })
                .prefault({}),
        })
        .prefault({}),
});

/** What a voice pass finds free when it starts: the performance cores, and the cores a CPU sample found idle. */
export interface VoiceFreeCores {
    performanceCores: number;
    idleCores: number;
}

/**
 * The worker count `auto` means right now: the idle cores, no more than the performance cores, at least one and at most
 * four, read once when a pass starts. Idle cores, not the load average: on this Mac the one-minute load sat at 10 to 30
 * while a CPU sample found 5 to 9 of 16 cores idle (2026-11-18), and a load rule gave one worker where four ran in 25 s
 * instead of 88 s for the same CPU seconds. A Mac with every core busy still gets one worker.
 */
export function voiceWorkerCount(workers: "auto" | number, free: VoiceFreeCores): number {
    if (workers !== "auto") {
        return workers;
    }

    return Math.max(1, Math.min(4, Math.floor(Math.min(free.performanceCores, free.idleCores))));
}

/** The audio a clip keeps before and after the heard stretch. */
export interface ListenPads {
    beforeSec: number;
    afterSec: number;
}

/** The saved pads, each side the other's when only one is set; undefined until the first `listen` saved them. */
export function listenPads(
    listen: Pick<z.output<typeof listenSchema>, "padBeforeSec" | "padAfterSec">
): ListenPads | undefined {
    const beforeSec = listen.padBeforeSec ?? listen.padAfterSec;
    const afterSec = listen.padAfterSec ?? listen.padBeforeSec;
    return beforeSec === undefined || afterSec === undefined ? undefined : { beforeSec, afterSec };
}

/** The summary headings whose bullets are action items or decisions, in the languages summaries are written in. */
const summarySchema = z.object({
    actionHeadings: z.array(z.string().trim().min(1)).default(["Další kroky", "Úkoly", "Next steps", "Action items"]),
    decisionHeadings: z.array(z.string().trim().min(1)).default(["Přijatá rozhodnutí", "Rozhodnutí", "Decisions"]),
});

interface LanguageDefaults {
    ocr: string[];
    render: { unclearLabel: string; readAloudLabel: string; lineLabel: string; polished: PolishedLanguagePhrases };
    fillers: { sounds: string[]; words: string[] };
}

const label = z.string().trim().min(1);
/** A phrase keeps its spaces: `{reason}` and the words around it are written as they are. */
const phrase = z.string().min(1);

/**
 * The fixed sentences a polished file of a meeting in this language writes (`tools meetings polish build`); a
 * `.polished.ts` may still set any of them in its own `phrases`. `{name}` is filled in.
 */
function polishedPhrasesSchema(defaults: PolishedLanguagePhrases) {
    return z.object({
        /** The last reading of an unclear word: `- c) something else`. */
        somethingElse: phrase.default(defaults.somethingElse),
        /** The last reading of a free question: `- c) someone else`. */
        someoneElse: phrase.default(defaults.someoneElse),
        /** {proposed} {confidence} {frame} {ocr}: an unresolved word the screen settled, stored in the record. */
        screenSettled: phrase.default(defaults.screenSettled),
        /** {proposed} {confidence} {frame} {ocr} {reason}: what the screen suggests for an unresolved word. */
        screenHint: phrase.default(defaults.screenHint),
        /** {reason}: the screen does not decide an unresolved word. */
        screenUndecided: phrase.default(defaults.screenUndecided),
        /** The speaker diff's reason for a confirmed line that records none. */
        confirmed: phrase.default(defaults.confirmed),
    });
}

/**
 * The filler words of one language, in the two levels the editor's `cutFillers` knows: `sounds` are never words
 * ("ehm"), `words` are fillers that are also real words ("jako" is "as" in "stejně jako"), cut only at level `all`.
 */
function fillersSchema(defaults: { sounds: string[]; words: string[] }) {
    return z.object({
        sounds: z.array(label).default(defaults.sounds),
        words: z.array(label).default(defaults.words),
    });
}

/** The default lists of a language the code ships (`FILLER_WORDS`), copied so a caller cannot change the table. */
function shippedFillers(code: string): { sounds: string[]; words: string[] } {
    const list = FILLER_WORDS[code];
    return { sounds: [...(list?.sounds ?? [])], words: [...(list?.words ?? [])] };
}

/** The polished-file phrases the code ships for a language, else the English ones; copied so a caller cannot change them. */
function shippedPolishedPhrases(code: string): PolishedLanguagePhrases {
    return { ...(POLISHED_PHRASES_BY_LANGUAGE[code] ?? DEFAULT_POLISHED_PHRASES) };
}

/** One spoken language: the Vision OCR languages for screen frames, the transcript's labels, and its word check. */
function languageSchema(defaults: LanguageDefaults) {
    return z.object({
        /** Vision OCR languages for the screen frames of a meeting in this language, in order of preference. */
        ocr: z.array(label).min(1).default(defaults.ocr),
        render: z
            .object({
                /** The word an open passage starts with in a transcript: `[nejasné: "<raw>"; 1) … 2) …]`. */
                unclearLabel: label.default(defaults.render.unclearLabel),
                /** How a quote names its source: `(<readAloudLabel> WikiProposals, <lineLabel> 33)`. */
                readAloudLabel: label.default(defaults.render.readAloudLabel),
                lineLabel: label.default(defaults.render.lineLabel),
                polished: polishedPhrasesSchema(defaults.render.polished).prefault({}),
            })
            .prefault({}),
        /** The spell provider of this language's word check (`hunspell`, `hunspell-cc0`, `macos`); unset is the default one. */
        wordCheck: label.optional(),
        /** The words `recorder cut-fillers` cuts for a transcript in this language (the editor's `cutFillers` op). */
        fillers: fillersSchema(defaults.fillers).prefault({}),
    });
}

/** A language with no block of defaults here: every key is written out. */
const customLanguageSchema = z.object({
    ocr: z.array(label).min(1),
    render: z.object({
        unclearLabel: label,
        readAloudLabel: label,
        lineLabel: label,
        /** A phrase left out is the shipped one of that code (`POLISHED_PHRASES_BY_LANGUAGE`), else the English one. */
        polished: polishedPhrasesSchema(DEFAULT_POLISHED_PHRASES).partial().optional(),
    }),
    wordCheck: label.optional(),
    /** A level left out is the shipped list of that code (`FILLER_WORDS`), or none for a code the editor has no list for. */
    fillers: z.object({ sounds: z.array(label).optional(), words: z.array(label).optional() }).optional(),
});

type LanguageBlock = z.output<ReturnType<typeof languageSchema>>;

/** One block per spoken language. A new one is a block here (or in the file, with every key) and a class in the word check. */
const languagesSchema = z
    .object({
        cs: languageSchema({
            ocr: ["cs-CZ", "en-US"],
            render: {
                unclearLabel: "nejasné",
                readAloudLabel: "čte z",
                lineLabel: "ř.",
                polished: shippedPolishedPhrases("cs"),
            },
            fillers: shippedFillers("cs"),
        }).prefault({}),
        sk: languageSchema({
            ocr: ["sk-SK", "cs-CZ", "en-US"],
            render: {
                unclearLabel: "nejasné",
                readAloudLabel: "číta z",
                lineLabel: "r.",
                polished: shippedPolishedPhrases("sk"),
            },
            fillers: shippedFillers("sk"),
        }).prefault({}),
    })
    .catchall(customLanguageSchema)
    // Filled here, not by each reader: `config show` (the Settings window) then lists what a cut removes, `en` included,
    // and a write of one level keeps the other level's shipped list. Writes edit the raw file, so nothing is stored.
    .transform(({ cs, sk, ...custom }): Record<string, LanguageBlock> & { cs: LanguageBlock; sk: LanguageBlock } => {
        const filled: Record<string, LanguageBlock> = {};

        for (const [code, block] of Object.entries(custom)) {
            const shipped = shippedFillers(code);
            filled[code] = {
                ...block,
                render: { ...block.render, polished: { ...shippedPolishedPhrases(code), ...block.render.polished } },
                fillers: {
                    sounds: block.fillers?.sounds ?? shipped.sounds,
                    words: block.fillers?.words ?? shipped.words,
                },
            };
        }

        return { ...filled, cs, sk };
    });

export type LanguageSettings = LanguageBlock;

/** How a meeting without a project gets one. */
const assignSchema = z.object({
    /** Ask in the decision inbox once for each meeting that has no project when its sources have linked. */
    ask: z.boolean().default(true),
    /** The watcher asks about meetings that started this recently; an older one is asked with `meetings assign ask`. */
    lookbackHours: z.number().int().positive().default(48),
    /** The most ranked project proposals one question lists. */
    maxProposals: z.number().int().min(1).max(20).default(5),
    /** A calendar entry counts as the meeting's when it overlaps it, or starts this many minutes before or after it. */
    calendarSlackMin: z.number().int().min(0).max(120).default(15),
    /** Calendar entries that start this many hours before a meeting can still cover it (never less than the slack). */
    calendarLookbehindHours: z.number().int().min(0).max(48).default(3),
    /** A meeting waits this many days for the owner to move it into a source folder (Wispr); then the folder step ends. */
    folderWaitDays: z.number().int().positive().max(365).default(14),
    /** A project question whose post failed is posted again after this many minutes, so a broken inbox is not hit on every look. */
    retryFailedMin: z
        .number()
        .int()
        .positive()
        .max(24 * 60)
        .default(10),
});

/**
 * What a voice guess may learn from besides answered questions and confirmations (`meetings.voices.guessFrom`). Each
 * value takes what the one before it takes:
 * - `answers`: nothing more (the default, and the only behaviour before the key existed);
 * - `enrolments`: also the samples a person enrolled by hand (`voices add --confirmed`);
 * - `assignments`: also the lines a person named by ear (a line assignment), each one a sample after `voices backfill`
 *   cut it from a clean window of one voice.
 */
export const VOICE_GUESS_SOURCES = ["answers", "enrolments", "assignments"] as const;
export type VoiceGuessSource = (typeof VOICE_GUESS_SOURCES)[number];

/** What an export does with a note that holds edits: see `global.export.ifEdited`. */
export const EXPORT_IF_EDITED = ["beside", "refuse", "replace"] as const;
export type ExportIfEdited = (typeof EXPORT_IF_EDITED)[number];

const storedConfigSchema = z
    .object({
        /** A newer version than this code writes still reads: its keys this code knows, the rest stay in the file. */
        version: z.number().int().min(MEETINGS_CONFIG_VERSION).default(MEETINGS_CONFIG_VERSION),
        meetings: z
            .object({
                voices: z
                    .object({
                        /**
                         * Seconds after the last learned sample before the meeting's speaker suggestions run again.
                         * Short, so names follow the answers while the user is still answering; a sample learned
                         * during a pass brings exactly one more pass.
                         */
                        reproposeDelaySec: z.number().min(0).max(2_147_483).default(1),
                        /**
                         * Which samples a person named outside an answered question may support a voice guess. They
                         * never give an applied name and never enter the strict library tier. One key for the whole
                         * library, because the guess tier reads the samples of every project. See
                         * `VOICE_GUESS_SOURCES`.
                         */
                        guessFrom: z.enum(VOICE_GUESS_SOURCES).default("answers"),
                        /** Whether an answer also teaches the whole voice it names, for guesses only. See `WHOLE_VOICE_SOURCES`. */
                        wholeVoices: z.enum(WHOLE_VOICE_SOURCES).optional(),
                        /** What the facts of a meeting may do with its voices, `teach` when unset. See `VOICE_WITNESS_USES`. */
                        witnesses: z.enum(VOICE_WITNESS_USES).optional(),
                        /** One question for a voice of several meetings, `once` when unset. See `VOICE_UNKNOWN_ASKS`. */
                        unknown: z.enum(VOICE_UNKNOWN_ASKS).optional(),
                    })
                    .prefault({}),
            })
            .prefault({}),
        global: z
            .object({
                dictionary: dictionaryLevelSchema.prefault({}),
                /** The language meetings are held in: its block in `languages` labels the transcript and reads the screen. */
                language: z.string().trim().min(1).default("cs"),
                capture: captureSchema.prefault({}),
                playback: playbackSchema.prefault({}),
                sources: z
                    .object({
                        prefer: z
                            .object({
                                /** Who was at the microphone and who was in the call, per stretch of speech. */
                                channels: sourcePreferenceSchema,
                                /** Whom the call's window showed as speaking or muted. */
                                speaking: sourcePreferenceSchema,
                            })
                            .prefault({}),
                    })
                    .prefault({}),
                summary: summarySchema.prefault({}),
                suggest: z
                    .object({
                        /** An item under this confidence that matters (enough words, or a decision) becomes a question. */
                        listenBelow: z.number().min(0).max(1).default(0.6),
                        longStretchWords: z.number().int().min(1).default(50),
                        /** Derive a low-confidence leave only after this many observed silent call minutes. */
                        leaveSilenceMinutes: z.number().min(1).max(120).default(10),
                        /** Seconds a roster mute read remains evidence without another mute read or observed speech. */
                        mutedCarrySec: z.number().nonnegative().default(DEFAULT_MUTED_CARRY_SEC),
                        /** `--with-suggested` applies a suggested item at this confidence or more; a lower one is marked unclear. */
                        applyAbove: z.number().min(0).max(1).default(DEFAULT_APPLY_ABOVE),
                        /** Budget for ordinary questions in one `items suggest` run. Voice exclusions can exceed it. */
                        questionCap: z.number().int().min(1).max(500).default(12),
                        /** `skip`: no meaning after words a plain code name only restates ("entity data" `EntityData`). */
                        restatedIdentifiers: z.enum(["skip", "mark"]).default("skip"),
                        /** Propose the spellings fixed "everywhere" in earlier meetings of the project again. */
                        fixedBefore: z.boolean().default(true),
                        terms: z
                            .object({
                                /** With suggestions included, apply a proposed term at this confidence. */
                                applyAbove: z.number().min(0).max(1).default(0.7),
                                phonetic: z
                                    .number()
                                    .min(0)
                                    .max(1)
                                    .default(DEFAULT_MIN_CONFIDENCE / 100),
                                unknownCandidate: z.number().min(0).max(1).default(0.8),
                                fuzzy: z
                                    .object({
                                        suggest: z.number().min(0).max(1).default(DEFAULT_FUZZY.suggest),
                                        apply: z.number().min(0).max(1).default(DEFAULT_FUZZY.apply),
                                    })
                                    .prefault({}),
                            })
                            .prefault({}),
                        /** Unknown words heard again and again become one word question each. */
                        words: z
                            .object({
                                /**
                                 * A word is asked about once it is heard at least this many times in one meeting. At 1,
                                 * a word heard once gets an item and a question too.
                                 */
                                minOccurrences: z.number().int().min(1).max(50).default(2),
                            })
                            .prefault({}),
                    })
                    .prefault({}),
                engine: engineRunSchema.prefault({}),
                speakerLabels: speakerLabelsSchema.prefault({}),
                words: wordsSchema.optional(),
                models: modelsSchema.optional(),
                assign: assignSchema.prefault({}),
                people: z
                    .object({
                        /**
                         * Where the people directory looks besides the meetings, the projects and the people book:
                         * Contacts (GenesisTools.app's Contacts grant), and the meetings' calendar attendees.
                         */
                        sources: z
                            .object({
                                contacts: z.boolean().default(true),
                                calendar: z.boolean().default(true),
                            })
                            .prefault({}),
                    })
                    .prefault({}),
                export: z
                    .object({
                        /**
                         * What `meetings export` does when the note it would replace holds edits the last export did
                         * not write: `beside` writes the new note next to it, `refuse` writes nothing, `replace`
                         * overwrites the edits.
                         */
                        ifEdited: z.enum(EXPORT_IF_EDITED).default("beside"),
                        /**
                         * Whether a transcript's Markdown and text forms mark a name no person confirmed (the source's
                         * own label, an agent's confirmation) with `°`, and explain the mark once.
                         */
                        markUnconfirmed: z.boolean().default(true),
                    })
                    .prefault({}),
            })
            .prefault({}),
        /** The known projects. `--project` with a new name adds one here. */
        projects: z.record(projectNameSchema, projectSchema).default({}),
        /** One block per transcript source, holding only the keys that source reads. */
        sources: sourcesSchema.prefault({}),
        languages: languagesSchema.prefault({}),
    })
    .superRefine((config, ctx) => {
        if (!(config.global.language in config.languages)) {
            ctx.addIssue({
                code: "custom",
                path: ["global", "language"],
                message: `no block languages.${config.global.language}; known: ${Object.keys(config.languages).join(", ")}`,
            });
        }
    });

type StoredConfig = z.infer<typeof storedConfigSchema>;

function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Version 1 to 2: `global.render` to `languages.<language>.render`, `global.playback.listen.budget` to
 * `global.suggest.questionCap` and `global.playback.listen.roundCap`, and `projects.<p>.match.wisprflow.folders` to
 * `sources.wisprflow.match.<p>.folders`. A key already in its new place wins.
 */
function migrateToV2(raw: Record<string, unknown>): void {
    const global = isObject(raw.global) ? raw.global : undefined;

    if (global && isObject(global.render)) {
        const language = typeof global.language === "string" ? global.language : "cs";
        const block = objectAt(objectAt(raw, "languages"), language);
        block.render = { ...global.render, ...(isObject(block.render) ? block.render : {}) };
        delete global.render;
    }

    const playback = global && isObject(global.playback) ? global.playback : undefined;
    const listen = playback && isObject(playback.listen) ? playback.listen : undefined;

    if (global && listen && listen.budget !== undefined) {
        const suggest = objectAt(global, "suggest");
        suggest.questionCap ??= listen.budget;
        listen.roundCap ??= listen.budget;
        delete listen.budget;
    }

    for (const [project, settings] of Object.entries(isObject(raw.projects) ? raw.projects : {})) {
        const match = isObject(settings) && isObject(settings.match) ? settings.match : undefined;

        if (!match || !isObject(match.wisprflow)) {
            continue;
        }

        const wispr = objectAt(objectAt(objectAt(raw, "sources"), "wisprflow"), "match");
        wispr[project] ??= match.wisprflow;
        delete match.wisprflow;

        if (Object.keys(match).length === 0 && isObject(settings)) {
            delete settings.match;
        }
    }
}

/**
 * Version 2 to 3: `projects.<p>.match.calendar.titles` to `projects.<p>.match.title.words`, since the words test the
 * meeting title from any source, not the calendar. Words already in the new place stay first; the old ones fill in.
 */
function migrateToV3(raw: Record<string, unknown>): void {
    for (const settings of Object.values(isObject(raw.projects) ? raw.projects : {})) {
        const match = isObject(settings) && isObject(settings.match) ? settings.match : undefined;
        const calendar = match && isObject(match.calendar) ? match.calendar : undefined;

        if (!match || !calendar || !Array.isArray(calendar.titles)) {
            continue;
        }

        const title = objectAt(match, "title");
        const words = Array.isArray(title.words) ? title.words : [];
        title.words = [...new Set([...words, ...calendar.titles])];
        delete calendar.titles;

        if (Object.keys(calendar).length === 0) {
            delete match.calendar;
        }
    }
}

/**
 * Version 3 to 4: `global.playback.listen.beep` to `listen.tone.enabled` and `beepLeadSec` to `listen.tone.leadSec`,
 * since the tone gained its sound and belongs to every Moment, not only the terminal's. A key already in its new place
 * wins.
 */
function migrateToV4(raw: Record<string, unknown>): void {
    const global = isObject(raw.global) ? raw.global : undefined;
    const playback = global && isObject(global.playback) ? global.playback : undefined;
    const listen = playback && isObject(playback.listen) ? playback.listen : undefined;

    if (!listen || (listen.beep === undefined && listen.beepLeadSec === undefined)) {
        return;
    }

    const tone = objectAt(listen, "tone");

    if (listen.beep !== undefined) {
        tone.enabled ??= listen.beep;
        delete listen.beep;
    }

    if (listen.beepLeadSec !== undefined) {
        tone.leadSec ??= listen.beepLeadSec;
        delete listen.beepLeadSec;
    }
}

/**
 * Version 4 to 5: `global.playback.listen.padSec` to `padBeforeSec` and `padAfterSec`, the same on both sides, since a
 * clip may hear more before the asked words than after them. A key already in its new place wins.
 */
function migrateToV5(raw: Record<string, unknown>): void {
    const global = isObject(raw.global) ? raw.global : undefined;
    const playback = global && isObject(global.playback) ? global.playback : undefined;
    const listen = playback && isObject(playback.listen) ? playback.listen : undefined;

    if (!listen || listen.padSec === undefined) {
        return;
    }

    listen.padBeforeSec ??= listen.padSec;
    listen.padAfterSec ??= listen.padSec;
    delete listen.padSec;
}

/** The current API groups repeat and its gap; old files keep the scalar switch and gap. */
function repeatInMemory(raw: Record<string, unknown>): void {
    const global = isObject(raw.global) ? raw.global : undefined;
    const playback = global && isObject(global.playback) ? global.playback : undefined;
    const listen = playback && isObject(playback.listen) ? playback.listen : undefined;
    if (!listen || (listen.repeat === undefined && listen.repeatGapSec === undefined)) {
        return;
    }

    const previous = listen.repeat;
    if (previous !== undefined && typeof previous !== "boolean" && !isObject(previous)) {
        return;
    }

    const repeat = isObject(previous) ? previous : {};
    if (typeof previous === "boolean") {
        repeat.enabled = previous;
    }

    if (listen.repeatGapSec !== undefined) {
        repeat.gapSec ??= listen.repeatGapSec;
    }

    listen.repeat = repeat;
    delete listen.repeatGapSec;
}

/** Version 7 restores the types older builds read, without changing the current API's grouped settings. */
function repeatOnDisk(raw: Record<string, unknown>): void {
    const global = isObject(raw.global) ? raw.global : undefined;
    const playback = global && isObject(global.playback) ? global.playback : undefined;
    const listen = playback && isObject(playback.listen) ? playback.listen : undefined;
    if (!listen || !isObject(listen.repeat)) {
        return;
    }

    const repeat = listen.repeat;
    listen.repeat = repeat.enabled === undefined ? true : repeat.enabled;
    if (repeat.gapSec !== undefined) {
        listen.repeatGapSec = repeat.gapSec;
    }
}

/** Version 8 splits term application from the general cutoff. An explicitly saved cutoff is grandfathered. */
function migrateTermCutoff(raw: Record<string, unknown>): void {
    const global = isObject(raw.global) ? raw.global : undefined;
    const suggest = global && isObject(global.suggest) ? global.suggest : undefined;
    if (!suggest || typeof suggest.applyAbove !== "number") {
        return;
    }
    if (suggest.terms === undefined) {
        suggest.terms = { applyAbove: suggest.applyAbove };
    } else if (isObject(suggest.terms) && suggest.terms.applyAbove === undefined) {
        suggest.terms.applyAbove = suggest.applyAbove;
    }
}

/**
 * Moves an older config to the current places, in place, one version step at a time. A file without a version is
 * version 1. Returns whether anything changed; a current config is left alone, so a second run changes nothing.
 */
export function migrateMeetingsConfig(raw: Record<string, unknown>): boolean {
    const version = typeof raw.version === "number" ? raw.version : 1;

    if (version >= MEETINGS_CONFIG_VERSION) {
        return false;
    }

    if (version < 2) {
        migrateToV2(raw);
    }

    if (version < 3) {
        migrateToV3(raw);
    }

    migrateToV4(raw);
    migrateToV5(raw);
    repeatInMemory(raw);
    repeatOnDisk(raw);
    migrateTermCutoff(raw);
    raw.version = MEETINGS_CONFIG_VERSION;
    return true;
}

/** The config as the code reads it: a version 1 shape is migrated first, every default is filled in. */
export const meetingsConfigSchema = z.preprocess((value) => {
    if (!isObject(value)) {
        return value;
    }

    const copy = structuredClone(value);
    migrateMeetingsConfig(copy);
    repeatInMemory(copy);
    return copy;
}, storedConfigSchema);

export type MeetingsConfig = z.infer<typeof meetingsConfigSchema>;
export type ProjectConfig = z.infer<typeof projectSchema>;

/** The block of a language: the meeting language (`global.language`) by default. */
export function languageSettings(config: Pick<StoredConfig, "global" | "languages">, code?: string): LanguageSettings {
    const wanted = code ?? config.global.language;
    const block = config.languages[wanted];

    if (!block) {
        throw new Error(`No languages.${wanted} block in the meetings config`);
    }

    return block;
}

/**
 * The phrases a polished file of a meeting in `code` (default `global.language`) writes, and where they come from:
 * the code's block in `languages` (`render.polished`), else the phrases the code ships for it (`en` has no block by
 * default), else the English ones.
 */
export function polishedPhrasesOf(
    config: Pick<StoredConfig, "global" | "languages">,
    code?: string
): { code: string; phrases: PolishedLanguagePhrases; from: "config" | "shipped" | "english" } {
    const wanted = code ?? config.global.language;
    const block = config.languages[wanted];

    if (block) {
        return { code: wanted, phrases: block.render.polished, from: "config" };
    }

    return {
        code: wanted,
        phrases: shippedPolishedPhrases(wanted),
        from: wanted in POLISHED_PHRASES_BY_LANGUAGE ? "shipped" : "english",
    };
}

/**
 * The filler lists the editor cuts with: the shipped list of each code (`FILLER_WORDS`, so `en` works without a
 * block), each replaced by the `fillers` of the same code in `languages`. A custom language without `fillers` keeps
 * the shipped list of its code, or has none.
 */
export function fillerListsOf(languages: MeetingsConfig["languages"]): FillerLists {
    const lists: FillerLists = { ...FILLER_WORDS };

    for (const [code, block] of Object.entries(languages)) {
        const own = block?.fillers;

        if (own) {
            lists[code] = { sounds: own.sounds, words: own.words };
        }
    }

    return lists;
}

/** What a recorder takes beyond the shared capture policy: its own block of `capture.recorders`. */
export function recorderSettings(
    capture: MeetingsConfig["global"]["capture"],
    id: FrameRecorderId = capture.backend
): Partial<z.infer<typeof nativeRecorderSchema>> {
    return capture.recorders[id];
}

/** Facts about a meeting that a project's match rules can test. */
export interface ProjectMatchFacts {
    /** The source the meeting came from, with the source's own folders for it. */
    source?: { id: MeetingSourceId; folders: string[] };
    calendar?: string;
    title?: string;
}

/** The folders of each source that put a meeting into `project`, as `{ source, folder }` pairs. */
export function sourceFolders(
    config: MeetingsConfig,
    project: string
): Array<{ source: MeetingSourceId; folder: string }> {
    return MEETING_SOURCE_IDS.flatMap((source) =>
        (config.sources[source].match[project]?.folders ?? []).map((folder) => ({ source, folder }))
    );
}

/** The known projects whose match rules fit these facts, in config order. */
export function matchProjects(config: MeetingsConfig, facts: ProjectMatchFacts): string[] {
    const folders = new Set((facts.source?.folders ?? []).map((name) => name.toLowerCase()));
    const sourceMatch = facts.source ? config.sources[facts.source.id].match : {};
    const title = facts.title?.toLowerCase() ?? "";
    const calendar = facts.calendar?.toLowerCase();

    return Object.entries(config.projects)
        .filter(([name, project]) => {
            const byFolder = (sourceMatch[name]?.folders ?? []).some((folder) => folders.has(folder.toLowerCase()));
            const match = project.match;
            const byCalendar =
                calendar !== undefined &&
                (match?.calendar?.calendars ?? []).some((one) => one.toLowerCase() === calendar);
            const byTitle =
                title !== "" && (match?.title?.words ?? []).some((word) => title.includes(word.toLowerCase()));

            return byFolder || byCalendar || byTitle;
        })
        .map(([name]) => name);
}

/** The dictionary for a meeting: global, then its project, then the meeting's own level. */
export function resolveDictionary(
    config: MeetingsConfig,
    options: { project?: string; meeting?: DictionaryLevel } = {}
): ResolvedDictionary {
    const project = options.project ? config.projects[options.project]?.dictionary : undefined;
    return mergeDictionaries([
        { entries: [], fuzzy: config.global.suggest.terms.fuzzy },
        config.global.dictionary,
        project,
        options.meeting,
    ]);
}

/** Where a dictionary level lives in the config. */
export type DictionaryScope = { kind: "global" } | { kind: "project"; project: string };

function formatIssues(error: z.ZodError, path: string, refused = false): string {
    const issues = error.issues.map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`);
    // A refused change is no broken file: say that nothing was written, not that the file is invalid (MC24).
    return refused
        ? `The change would make the meetings config invalid, so nothing was written (${path}):\n${issues.join("\n")}`
        : `Invalid meetings config at ${path}:\n${issues.join("\n")}`;
}

/** `~/.genesis-tools/meetings/config.json`: read with every default filled in, changed only through `update()`. */
export class MeetingsConfigStore {
    readonly storage: Storage;

    constructor(storage = new Storage("meetings")) {
        this.storage = storage;
    }

    get path(): string {
        return this.storage.getConfigPath();
    }

    /**
     * The config with defaults and legacy migration applied in memory. Reads, including diagnostics, never rewrite
     * the file. An explicit update migrates the saved shape under its existing lock.
     */
    async read(): Promise<MeetingsConfig> {
        return (await this.readWithSource()).config;
    }

    /** One file read supplies effective values and the keys that were explicitly saved. */
    async readWithSource(): Promise<{ config: MeetingsConfig; raw: Record<string, unknown> }> {
        const raw = (await this.storage.getConfig<Record<string, unknown>>()) ?? {};
        const parsed = meetingsConfigSchema.safeParse(raw);

        if (!parsed.success) {
            throw new Error(formatIssues(parsed.error, this.path));
        }

        return { config: parsed.data, raw };
    }

    /**
     * Changes the file under its lock. `mutate` edits the raw JSON (so keys a person wrote stay as written), and the
     * result must still validate, or nothing is written. A version 1 file is migrated before `mutate` sees it.
     */
    async update(mutate: (raw: Record<string, unknown>) => void): Promise<MeetingsConfig> {
        let validated: MeetingsConfig | undefined;

        await this.storage.atomicConfigUpdate<Record<string, unknown>>((raw) => {
            migrateMeetingsConfig(raw);
            repeatInMemory(raw);
            mutate(raw);
            const parsed = meetingsConfigSchema.safeParse(raw);

            if (!parsed.success) {
                throw new Error(formatIssues(parsed.error, this.path, true));
            }

            validated = parsed.data;
            repeatOnDisk(raw);
        });

        log.debug({ path: this.path }, "meetings config updated");
        return validated!;
    }

    /** Adds a project to the known ones. Returns false when it was known already. */
    async addProject(name: string): Promise<boolean> {
        projectNameSchema.parse(name);
        let added = false;

        await this.update((raw) => {
            const projects = objectAt(raw, "projects");

            if (!projects[name]) {
                projects[name] = {};
                added = true;
            }
        });

        return added;
    }

    /**
     * Adds or replaces the entry for `entry.value` in one dictionary level. `ifAbsent`: only add it; an entry with that
     * value in the level (made again since an Undo's remove) is refused with `dictionary-exists`.
     */
    async putDictionaryEntry(
        scope: DictionaryScope,
        entry: DictionaryEntry,
        options: { ifAbsent?: boolean } = {}
    ): Promise<MeetingsConfig> {
        return this.putDictionaryEntries(scope, [entry], options);
    }

    /** Adds or replaces several entries in one level, in one write. `ifAbsent`: see `putDictionaryEntry`. */
    async putDictionaryEntries(
        scope: DictionaryScope,
        added: DictionaryEntry[],
        options: { ifAbsent?: boolean } = {}
    ): Promise<MeetingsConfig> {
        return (await this.editDictionary(scope, { put: added, ifAbsent: options.ifAbsent })).config;
    }

    /**
     * Replaces the entry for `previous` with `entry` (a renamed entry is a new value) in one write, in its place. The
     * whole config must still validate, so a refused entry leaves `previous` as it was.
     */
    async replaceDictionaryEntry(
        scope: DictionaryScope,
        previous: string,
        entry: DictionaryEntry
    ): Promise<MeetingsConfig> {
        return (await this.editDictionary(scope, { rename: { previous, entry } })).config;
    }

    /**
     * Puts entries into one dictionary level, or renames one entry, in ONE write. A project level the file does not
     * know yet joins the known projects in that same write, so an entry the config refuses leaves both the dictionary
     * and the project list as they were. `projectAdded` says whether the project was new.
     */
    async editDictionary(
        scope: DictionaryScope,
        edit: { put: DictionaryEntry[]; ifAbsent?: boolean } | { rename: { previous: string; entry: DictionaryEntry } }
    ): Promise<{ config: MeetingsConfig; projectAdded: boolean }> {
        let projectAdded = false;
        const config = await this.update((raw) => {
            projectAdded = scope.kind === "project" && !isObject(objectAt(raw, "projects")[scope.project]);
            const level = dictionaryAt(raw, scope);
            const entries = Array.isArray(level.entries) ? (level.entries as StoredDictionaryEntry[]) : [];
            level.entries = "rename" in edit ? renamedEntries(entries, edit.rename) : putEntries(scope, entries, edit);
        });

        return { config, projectAdded };
    }

    /** Sets how abbreviations expand on one level. */
    async setAbbrExpansion(scope: DictionaryScope, mode: AbbrExpansion): Promise<MeetingsConfig> {
        return this.update((raw) => {
            dictionaryAt(raw, scope).abbrExpansion = mode;
        });
    }

    /** Saves the audio `tools meetings listen` cuts before and after a question's range. */
    async setListenPads(pads: ListenPads): Promise<MeetingsConfig> {
        return this.update((raw) => {
            const listen = objectAt(objectAt(objectAt(raw, "global"), "playback"), "listen");
            listen.padBeforeSec = pads.beforeSec;
            listen.padAfterSec = pads.afterSec;
        });
    }

    /** Turns one source's autostart on or off, keeping its other settings. */
    async setAutoRecord(enabled: boolean, source: MeetingSourceId = "wisprflow"): Promise<MeetingsConfig> {
        return this.update((raw) => {
            objectAt(objectAt(objectAt(raw, "sources"), source), "autoRecord").enabled = enabled;
        });
    }

    /** Removes the entry for `value` from one level. Returns false when it was not there. */
    async removeDictionaryEntry(scope: DictionaryScope, value: string): Promise<boolean> {
        let removed = false;

        await this.update((raw) => {
            const level = dictionaryAt(raw, scope);
            const entries = Array.isArray(level.entries) ? (level.entries as StoredDictionaryEntry[]) : [];
            const kept = entries.filter((existing) => existing.value !== value);
            removed = kept.length !== entries.length;
            level.entries = kept;
        });

        return removed;
    }

    /**
     * Changes the entry for one value only while it is still `expected`, compared under the config lock: `next`
     * replaces it in its place, no `next` removes it, no `expected` means the value must be absent (then `next` is
     * added). `unchanged`: the level holds `next` already (or neither). `conflict`: the entry is something else now,
     * so a dictionary edit made after the caller read it is left as it is.
     */
    async changeDictionaryEntryIfSame(
        scope: DictionaryScope,
        change: { expected?: DictionaryEntry; next?: DictionaryEntry }
    ): Promise<"written" | "unchanged" | "conflict"> {
        const value = (change.expected ?? change.next)?.value;

        if (value === undefined) {
            return "unchanged";
        }

        let outcome: "written" | "unchanged" | "conflict" = "unchanged";

        await this.update((raw) => {
            const level = dictionaryAt(raw, scope);
            const entries = Array.isArray(level.entries) ? (level.entries as StoredDictionaryEntry[]) : [];
            const at = entries.findIndex((existing) => existing.value === value);
            const current = at === -1 ? undefined : entries[at];

            if (sameStoredEntry(current, change.next)) {
                outcome = "unchanged";
                return;
            }

            if (!sameStoredEntry(current, change.expected)) {
                outcome = "conflict";
                return;
            }

            const kept = entries.filter((existing) => existing.value !== value);

            if (change.next) {
                kept.splice(at === -1 ? kept.length : at, 0, change.next);
            }

            level.entries = kept;
            outcome = "written";
        });

        return outcome;
    }

    /** Adds and removes known labels of a project; the project joins the known ones. Returns its labels. */
    async setProjectLabels(project: string, change: { add?: string[]; remove?: string[] }): Promise<string[]> {
        projectNameSchema.parse(project);
        const config = await this.update((raw) => {
            const settings = objectAt(objectAt(raw, "projects"), project);
            const remove = new Set((change.remove ?? []).map((label) => label.trim().toLowerCase()));
            const current = stringList(settings.labels).filter((label) => !remove.has(label.toLowerCase()));
            const added = (change.add ?? []).map((label) => label.trim()).filter((label) => label.length > 0);
            settings.labels = mergeLabels(current, added);
        });

        return config.projects[project]?.labels ?? [];
    }

    /** Saves the engine mode of a known project, or removes it (`undefined`). An unknown project is refused. */
    async setProjectMode(project: string, mode: MeetingsModeName | undefined): Promise<MeetingsConfig> {
        projectNameSchema.parse(project);
        return this.update((raw) => {
            const settings = objectAt(raw, "projects")[project];

            if (!isObject(settings)) {
                const known = Object.keys(objectAt(raw, "projects"));
                throw new UnknownProjectError(
                    project,
                    `No project ${project}. The known ones: ${known.join(", ") || "none"}`
                );
            }

            if (mode) {
                settings.mode = mode;
            } else {
                delete settings.mode;
            }
        });
    }

    async setPersonDetails(options: {
        project: string;
        name: string;
        role?: string;
        aliases?: string[];
    }): Promise<MeetingsConfig> {
        return this.update((raw) => {
            const match = objectAt(objectAt(objectAt(raw, "projects"), options.project), "match");
            const people = rawPeople(match.people);
            const person = people.find((person) => samePerson(person, { name: options.name }));
            if (!person) {
                throw new Error(`No paired person ${options.name} in ${options.project}`);
            }
            if (options.role !== undefined) {
                person.role = options.role.trim() || undefined;
            }
            if (options.aliases !== undefined) {
                person.aliases = options.aliases;
            }
            match.people = people;
        });
    }

    /** Pairs people with a project through one source (a calendar entry or a manual pairing). */
    async pairPeople(options: { project: string; people: PersonRef[]; by: PairedBy }): Promise<MeetingsConfig> {
        projectNameSchema.parse(options.project);

        return this.update((raw) => {
            const match = objectAt(objectAt(objectAt(raw, "projects"), options.project), "match");
            match.people = addPairings(rawPeople(match.people), options.people, options.by);
        });
    }

    /** Pairs only previously unpaired people in one atomic write and returns exactly what that write added. */
    async pairUnpairedPeople(options: {
        project: string;
        people: Array<{ person: PersonRef; by: PairedBy }>;
    }): Promise<Array<{ name: string; email?: string; by: PairedBy }>> {
        projectNameSchema.parse(options.project);
        let added: Array<{ name: string; email?: string; by: PairedBy }> = [];
        const allowed = withoutSelf(options.people.map((entry) => entry.person));
        await this.update((raw) => {
            added = [];
            const project = objectAt(raw, "projects")[options.project];
            if (!isObject(project)) {
                throw new Error(`No project ${options.project}.`);
            }
            const match = objectAt(project, "match");
            let people = rawPeople(match.people);
            for (const { person, by } of options.people) {
                if (
                    !allowed.some((candidate) => samePerson(candidate, person)) ||
                    people.some((existing) => samePerson(existing, person))
                ) {
                    continue;
                }
                people = addPairings(people, [person], by);
                added.push({ name: person.name, ...(person.email ? { email: person.email } : {}), by });
            }
            match.people = people;
        });
        return added;
    }

    /** Undo one pairing source without removing another relationship of the same person. */
    async unpairSource(project: string, person: PersonRef, source: PairedBy): Promise<UnpairResult["removed"]> {
        let removed: UnpairResult["removed"] = [];
        await this.update((raw) => {
            const settings = objectAt(raw, "projects")[project];
            const match = isObject(settings) && isObject(settings.match) ? settings.match : undefined;
            if (!match) {
                return;
            }
            const result = removeSourcePairing(rawPeople(match.people), person, source);
            match.people = result.people;
            removed = result.removed;
        });
        return removed;
    }

    /** Removes the pairings one calendar entry made, in every project; a person another source pairs stays. */
    async unpairEntry(
        entryId: string
    ): Promise<Array<{ project: string; name: string; email?: string; left: boolean }>> {
        const removed: Array<{ project: string; name: string; email?: string; left: boolean }> = [];

        await this.update((raw) => {
            for (const [project, settings] of Object.entries(objectAt(raw, "projects"))) {
                const match = isObject(settings) && isObject(settings.match) ? settings.match : undefined;

                if (!match || match.people === undefined) {
                    continue;
                }

                const result = removeEntryPairings(rawPeople(match.people), entryId);
                match.people = result.people;
                removed.push(...result.removed.map((person) => ({ project, ...person })));
            }
        });

        log.debug({ entryId, removed: removed.length }, "calendar entry unpaired");
        return removed;
    }

    /** Removes a person from a project, whatever paired them. Returns false when they were not paired with it. */
    async unpairPerson(project: string, person: PersonRef): Promise<boolean> {
        let removed = false;

        await this.update((raw) => {
            const settings = objectAt(raw, "projects")[project];
            const match = isObject(settings) && isObject(settings.match) ? settings.match : undefined;

            if (!match) {
                return;
            }

            const people = rawPeople(match.people);
            const kept = people.filter((existing) => !samePerson(existing, person));
            removed = kept.length !== people.length;
            match.people = kept;
        });

        return removed;
    }

    /**
     * Pairs a source's folder with a known project: a meeting in it then goes to the project. False when it was paired.
     * An unknown project is refused, so a late answer cannot bring back a project that was renamed or removed.
     */
    async addSourceFolder(source: MeetingSourceId, project: string, folder: string): Promise<boolean> {
        projectNameSchema.parse(project);
        let added = false;

        await this.update((raw) => {
            const projects = objectAt(raw, "projects");

            if (!projects[project]) {
                throw new UnknownProjectError(
                    project,
                    `No project ${project}, so the ${source} folder "${folder}" is not paired`
                );
            }

            const match = objectAt(objectAt(objectAt(objectAt(raw, "sources"), source), "match"), project);
            const folders = stringList(match.folders);
            added = !folders.some((known) => known.toLowerCase() === folder.toLowerCase());
            match.folders = added ? [...folders, folder] : folders;
        });

        return added;
    }
}

/** A project the config does not have (removed or renamed meanwhile), so a pairing for it is refused. */
export class UnknownProjectError extends Error {
    constructor(
        readonly project: string,
        message: string
    ) {
        super(message);
        this.name = "UnknownProjectError";
    }
}

function stringList(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** Labels in their first spelling, compared without case. */
export function mergeLabels(current: string[], added: string[]): string[] {
    const merged = [...current];

    for (const label of added) {
        if (!merged.some((known) => known.toLowerCase() === label.toLowerCase())) {
            merged.push(label);
        }
    }

    return merged;
}

function rawPeople(value: unknown): z.infer<typeof pairedPersonSchema>[] {
    if (value === undefined) {
        return [];
    }

    return z.array(pairedPersonSchema).parse(value);
}

function objectAt(parent: Record<string, unknown>, key: string): Record<string, unknown> {
    const value = parent[key];

    if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }

    const created: Record<string, unknown> = {};
    parent[key] = created;
    return created;
}

function dictionaryAt(raw: Record<string, unknown>, scope: DictionaryScope): Record<string, unknown> {
    if (scope.kind === "global") {
        return objectAt(objectAt(raw, "global"), "dictionary");
    }

    projectNameSchema.parse(scope.project);
    return objectAt(objectAt(objectAt(raw, "projects"), scope.project), "dictionary");
}

type StoredDictionaryEntry = { value?: unknown };

/** Whether a stored entry is `entry` as the dictionary reads it; an absent entry matches only an absent one. */
function sameStoredEntry(stored: StoredDictionaryEntry | undefined, entry: DictionaryEntry | undefined): boolean {
    if (!stored || !entry) {
        return !stored && !entry;
    }

    const parsed = dictionaryEntrySchema.safeParse(stored);
    return (
        parsed.success && isDeepStrictEqual(definedKeys(parsed.data), definedKeys(dictionaryEntrySchema.parse(entry)))
    );
}

function definedKeys(entry: DictionaryEntry): Record<string, unknown> {
    return Object.fromEntries(Object.entries(entry).filter(([, field]) => field !== undefined));
}

/** The level's entries with `previous` replaced by `entry` in its place; an older entry with the new value goes. */
function renamedEntries(
    entries: StoredDictionaryEntry[],
    rename: { previous: string; entry: DictionaryEntry }
): StoredDictionaryEntry[] {
    const { previous, entry } = rename;
    const at = entries.findIndex((existing) => existing.value === previous);
    const kept = entries.filter((existing) => existing.value !== previous && existing.value !== entry.value);
    kept.splice(at === -1 ? kept.length : Math.min(at, kept.length), 0, entry);
    return kept;
}

/** The level's entries with `put` added or replacing their values; `ifAbsent` refuses a value already there. */
function putEntries(
    scope: DictionaryScope,
    entries: StoredDictionaryEntry[],
    edit: { put: DictionaryEntry[]; ifAbsent?: boolean }
): StoredDictionaryEntry[] {
    const values = new Set(edit.put.map((entry) => entry.value));
    const present = edit.ifAbsent
        ? entries.find((existing) => typeof existing.value === "string" && values.has(existing.value))
        : undefined;

    if (present) {
        throw new MeetingsConflictError(
            "dictionary-exists",
            `${String(present.value)} is in the ${scope.kind === "project" ? `project ${scope.project}` : "global"} dictionary already; it was left as it is`
        );
    }

    return [
        ...entries.filter((existing) => typeof existing.value !== "string" || !values.has(existing.value)),
        ...edit.put,
    ];
}
