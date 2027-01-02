import { z } from "zod";
import { GPU_LOCAL_STATES } from "../gpu/local-states";
import { CONSENT_KINDS, LEARNED_VOICE_PROVIDERS, sendSubjectSchema } from "./types";

/** The shapes of the learned voices that a window reads. This file loads no driver, because each tool reads it at its start. */

export const OWN_VOICE_LANGUAGES = ["cs", "sk", "en"] as const;
export type OwnVoiceLanguage = (typeof OWN_VOICE_LANGUAGES)[number];

export const OWN_VOICE_WAYS = ["fingerprint", "codes", "elevenlabs", "zyphra"] as const;
export type OwnVoiceWay = (typeof OWN_VOICE_WAYS)[number];

const sizeSchema = z.object({ bytes: z.number(), size: z.string() });

export const ownVoiceStateSchema = z.object({
    ways: z.array(
        z.object({
            id: z.enum(OWN_VOICE_WAYS),
            title: z.string(),
            /** Who learns it this way: a model of this Mac or a service, by its name. */
            learner: z.string(),
            note: z.string().nullable(),
            /** What a good recording is, and where it goes. */
            hint: z.string(),
            /** The site that gets the recording, which the consent has to name. Null: it stays on this Mac. */
            sendsTo: z.string().nullable(),
            /** What has to be loaded to this Mac before this way can learn. */
            missing: sizeSchema.nullable(),
            /** One sentence for a person when this way cannot learn here. */
            why: z.string().nullable(),
        })
    ),
});
export type OwnVoiceState = z.infer<typeof ownVoiceStateSchema>;

/** A model that learns and speaks on this Mac, as a person reads it before he loads a part of it. */
export const voiceModelSchema = z.object({
    id: z.string(),
    title: z.string(),
    maker: z.string(),
    licence: z.string(),
    parameters: z.string(),
    languages: z.string(),
    about: z.string(),
    /** The page of its maker. */
    page: z.string(),
    /** The folder with its files. Null: nothing of it is on this Mac. */
    folder: z.string().nullable(),
    here: sizeSchema.nullable(),
    /** One sentence for a person when it cannot work here, whatever is loaded. */
    why: z.string().nullable(),
    /** The line for a terminal that builds its missing program, and what that needs. Null: nothing has to be built. */
    build: z.object({ command: z.string(), about: z.string() }).nullable(),
    parts: z.array(
        z.object({
            id: z.string(),
            title: z.string(),
            about: z.string(),
            size: sizeSchema,
            /** What a load would bring. Null: it is on this Mac. */
            missing: sizeSchema.nullable(),
            /** Whether the voices speak with it. Null: that is no choice. */
            inUse: z.boolean().nullable(),
            /** One sentence when it cannot go. */
            stays: z.string().nullable(),
        })
    ),
});
export type VoiceModelState = z.infer<typeof voiceModelSchema>;

/** The part of a model that is being loaded now. */
export const loadingNowSchema = z.object({
    model: z.string(),
    part: z.string(),
    title: z.string(),
    words: z.string(),
    share: z.number().nullable(),
});
export type LoadingNow = z.infer<typeof loadingNowSchema>;

export const modelPartArgs = z.object({ model: z.string().min(1), part: z.string().min(1) });
/** The bytes are those that the person saw. More than that is refused. */
export const loadPartArgs = modelPartArgs.extend({ loadsBytes: z.number().int().nonnegative() });

export const voiceServiceSchema = z.object({
    provider: z.enum(LEARNED_VOICE_PROVIDERS),
    title: z.string(),
    /** Where the recording goes. */
    site: z.string(),
    on: z.boolean(),
    /** One sentence for a person when it cannot be used now, such as an account that is missing. */
    why: z.string().nullable(),
    /** Nobody knows what he chose, because the file with it cannot be read. It counts as off. */
    unread: z.literal(true).optional(),
});
export type VoiceService = z.infer<typeof voiceServiceSchema>;

export const sayProfileSchema = z.object({
    app: z.string(),
    /** For a person: "Alice (exact)", "Zuzana, macOS". */
    speaksWith: z.string(),
    /** The learned voice that it speaks with. */
    voiceId: z.string().nullable(),
    /** It has no voice of its own, so it speaks with what the profile `default` has. */
    asDefault: z.boolean(),
});
export type SayProfile = z.infer<typeof sayProfileSchema>;

/** A copy that speaks on a rented GPU, as this Mac knows it. */
export const rentedRowSchema = z.object({
    company: z.string(),
    state: z.enum(GPU_LOCAL_STATES),
    words: z.string(),
    /** What a start takes and costs. Null: not set up. */
    wake: z.object({ sec: z.number(), usd: z.number() }).nullable(),
    awakeUntil: z.string().nullable(),
    /** The name of the voice of this Mac that speaks while the GPU sleeps. Null: macOS speaks. */
    standIn: z.string().nullable(),
    /** Why the copy cannot speak there: the GPU uses another account now. */
    otherAccount: z.string().nullable().default(null),
});
export type RentedRow = z.infer<typeof rentedRowSchema>;

/** What the person is asked before a sound that needs its own yes goes: see `sends.ts`. */
export const sendQuestionSchema = z.object({
    subject: sendSubjectSchema.shape.kind,
    id: z.string(),
    site: z.string(),
    accountId: z.string(),
    title: z.string(),
    text: z.string(),
    confirm: z.string(),
    decline: z.string(),
});

export const gpuCopyPlanSchema = z.object({
    /** What the person is asked, in these words. */
    question: z.string(),
    /** Where the codes go, which the yes has to name. */
    site: z.string(),
    company: z.string(),
    name: z.string(),
    /** Asked in place of `question` when the codes need their own yes. */
    send: sendQuestionSchema.nullable(),
    wake: z.object({ sec: z.number(), usd: z.number() }).nullable(),
    usedUsd: z.number().nullable(),
    limitUsd: z.number().nullable(),
});
export type GpuCopyPlanShown = z.infer<typeof gpuCopyPlanSchema>;

export const rentedPlaySchema = z.object({
    path: z.string(),
    note: z.string().nullable(),
    /** One sentence when another voice spoke. */
    line: z.string().nullable(),
});
export type RentedPlay = z.infer<typeof rentedPlaySchema>;

export const learnedVoiceRowSchema = z.object({
    id: z.string(),
    name: z.string(),
    /** In words: "exact", "Czech". */
    way: z.string(),
    /** The model or the service that learned it, by its name. */
    learner: z.string(),
    /** Who speaks with it, for `voices.cues`. */
    provider: z.enum(LEARNED_VOICE_PROVIDERS),
    model: z.string(),
    language: z.string(),
    languageCode: z.enum(OWN_VOICE_LANGUAGES),
    learnedAt: z.string(),
    /** The service that holds it. Null: it is on this Mac. */
    heldAt: z.string().nullable(),
    /** Whether `voices.sample` can play it. A voice at a service costs money for each sentence. */
    canListen: z.boolean(),
    /** One sentence when it cannot speak here. */
    problem: z.string().nullable(),
    /** Whether a copy of it can be made for a rented GPU. */
    canCopy: z.boolean(),
    /** Set when it is such a copy. */
    rented: rentedRowSchema.nullable(),
});
export type LearnedVoiceRow = z.infer<typeof learnedVoiceRowSchema>;

/** What a voice can be asked for in its text, one button each: see `ai/cues/guide.ts`. */
export const cueShownSchema = z.object({
    id: z.string(),
    /** The title of its group. */
    group: z.string(),
    title: z.string(),
    about: z.string(),
    /** What goes to the cursor, or before the chosen words. */
    before: z.string(),
    /** What goes behind the chosen words. */
    after: z.string(),
});

/** The voice that is being made now. */
export const learningNowSchema = z.object({
    name: z.string(),
    words: z.string(),
    /** From 0 to 1, or null when nobody knows how far it is. */
    share: z.number().nullable(),
});
export type LearningNow = z.infer<typeof learningNowSchema>;

export const sendRowSchema = z.object({
    site: z.string(),
    accountId: z.string(),
    /** The name of the account. */
    account: z.string(),
    at: z.string(),
});
export type SendRow = z.infer<typeof sendRowSchema>;

export const sendQuestionsArgs = z.object({
    /** A recording to learn from, with the ways that the person chose. */
    recording: z.string().optional(),
    from: z.string().optional(),
    ways: z.array(z.enum(OWN_VOICE_WAYS)).optional(),
    /** Or a copy on a rented GPU that he wants to hear. */
    voice: z.string().optional(),
});
export type SendQuestionsArgs = z.infer<typeof sendQuestionsArgs>;
export const sendQuestionsSchema = z.object({ questions: z.array(sendQuestionSchema) });

export const sendYesArgs = sendQuestionSchema.pick({ subject: true, id: true, site: true, accountId: true });
export type SendYesArgs = z.infer<typeof sendYesArgs>;

export const recordingRowSchema = z.object({
    id: z.string(),
    person: z.string(),
    owner: z.boolean(),
    /** In words: "Czech". */
    language: z.string(),
    languageCode: z.enum(OWN_VOICE_LANGUAGES),
    recordedAt: z.string(),
    savedAt: z.string(),
    seconds: z.number(),
    /** In words: "Microphone", "Your meetings". */
    from: z.string(),
    /** It holds lines of work meetings, so each service and account needs its own yes. */
    fromMeetings: z.boolean(),
    /** Where a person said it may go. */
    sends: z.array(sendRowSchema),
    /** What is said in it. Empty: nobody knows. */
    text: z.string(),
    path: z.string(),
    /** The learned voices that were learned from it, by their names. */
    voices: z.array(z.string()),
});
export type RecordingRow = z.infer<typeof recordingRowSchema>;

export const meetingPeopleSchema = z.object({
    people: z.array(
        z.object({
            name: z.string(),
            samples: z.number(),
            seconds: z.number(),
            owner: z.boolean(),
            /** Why this voice cannot be taken. Null: it is yours. */
            closed: z.string().nullable(),
        })
    ),
    /** One sentence when meetings cannot be read. */
    problem: z.string().nullable(),
});
export type MeetingPeople = z.infer<typeof meetingPeopleSchema>;

export const collectFromMeetingsArgs = z.object({
    language: z.enum(OWN_VOICE_LANGUAGES),
    /** What the recording is called. Your name in meetings, when empty. */
    person: z.string().trim().max(60).optional(),
});
export const collectedSchema = z.object({ id: z.string(), pieces: z.number(), seconds: z.number() });

export const voicesStateSchema = z.object({
    voices: z.array(learnedVoiceRowSchema),
    /** The library of spoken recordings, the newest first. */
    recordings: z.array(recordingRowSchema),
    /** The yeses that stand with a voice, because its recording is older than the library. */
    voiceSends: z.array(z.object({ voiceId: z.string(), name: z.string(), sends: z.array(sendRowSchema) })),
    /** The people of meetings. Null: nobody asked for them, because reading them takes time. */
    meetings: meetingPeopleSchema.nullable(),
    ways: ownVoiceStateSchema.shape.ways,
    models: z.array(voiceModelSchema),
    services: z.array(voiceServiceSchema),
    /** The profiles of `tools say`. */
    profiles: z.array(sayProfileSchema),
    /** For each language that a voice speaks: what a person can read aloud, and what a new voice says first. */
    reading: z.array(
        z.object({
            language: z.enum(OWN_VOICE_LANGUAGES),
            title: z.string(),
            lines: z.array(z.string()),
            sample: z.string(),
        })
    ),
    /** Seconds of speech in a recording. */
    speech: z.object({ atLeast: z.number(), enough: z.number(), atMost: z.number() }),
    learning: learningNowSchema.nullable(),
    loading: loadingNowSchema.nullable(),
    /** The rented GPU that starts now, for the copy `name` is its id. */
    waking: learningNowSchema.nullable(),
});
export type VoicesState = z.infer<typeof voicesStateSchema>;

export const learnVoiceArgs = z.object({
    /** The path of the recording. It stands in no log. */
    recording: z.string().min(1),
    name: z.string().trim().min(1, "Give the voice a name.").max(60, "Give the voice a shorter name."),
    language: z.enum(OWN_VOICE_LANGUAGES),
    /** Each way as the person saw it: what it loads, and the site that gets the recording. More than that is refused. */
    ways: z
        .array(
            z.object({
                id: z.enum(OWN_VOICE_WAYS),
                loadsBytes: z.number().int().nonnegative(),
                sendsTo: z.string().nullable(),
            })
        )
        .min(1),
    consent: z.enum(CONSENT_KINDS),
    /** The library id, when the recording is one of the library. */
    from: z.string().optional(),
    /** Where a new recording came from. A file, when nobody says. */
    source: z.enum(["microphone", "file"]).optional(),
    /** He read the sentences that the window shows, so they are the text of the recording. */
    readAloud: z.boolean().optional(),
});
export type LearnVoiceArgs = z.infer<typeof learnVoiceArgs>;

export const learnedWaysSchema = z.object({
    voices: z.array(z.object({ id: z.string(), name: z.string() })),
    /** A way that failed takes nothing from the others. */
    failed: z.array(z.object({ way: z.enum(OWN_VOICE_WAYS), why: z.string() })),
});
