import type { AIProviderType } from "@genesiscz/utils/config/ai.types";
import { z } from "zod";
import type { ModelLoad } from "../local/artifacts/model-files";

/** The services that learn a voice. A new one is one file, one row in `learners.ts` and one name here. */
export const LEARNED_VOICE_PROVIDERS = ["zonos3", "elevenlabs", "zyphra", "gpu"] as const;
export type LearnedVoiceProvider = (typeof LEARNED_VOICE_PROVIDERS)[number];

/** The folder name of a learned voice. It goes into paths, so it has no dots and no separators. */
export const LEARNED_VOICE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const CONSENT_KINDS = ["own-voice", "written-consent"] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

/** One yes to send a recording, or the codes of a voice, to one account at one site. */
export const sendSchema = z.object({ site: z.string().min(1), accountId: z.string().min(1), at: z.string() });
export type Send = z.infer<typeof sendSchema>;

/** What a yes is stored with: a recording of the library, or a voice that has none. */
export const sendSubjectSchema = z.object({ kind: z.enum(["recording", "voice"]), id: z.string().min(1) });
export type SendSubjectRef = z.infer<typeof sendSubjectSchema>;

/** The file `<ai data>/voices/<id>/voice.json`. The recording itself is in the library, `recordings.ts`. */
export const learnedVoiceSchema = z.object({
    version: z.literal(1),
    id: z.string().regex(LEARNED_VOICE_ID),
    name: z.string().min(1),
    provider: z.enum(LEARNED_VOICE_PROVIDERS),
    model: z.string(),
    /** How the service learned it: one of `VoiceLearner.ways`. */
    way: z.string(),
    language: z.string(),
    learnedAt: z.string(),
    /** `id`: the recording in the library. A voice that was learned before the library has none. */
    recording: z.object({ sha256: z.string(), seconds: z.number(), id: z.string().optional() }),
    consent: z.object({
        by: z.literal("person"),
        kind: z.enum(CONSENT_KINDS),
        at: z.string(),
        /** Where the recording was sent, as the person read it in the question. Absent: it stayed on this Mac. */
        sendsTo: z.string().optional(),
    }),
    /** A voice that a service holds: nothing of it is on this Mac, and it speaks only through this account. */
    held: z.object({ accountId: z.string(), voiceId: z.string() }).optional(),
    /** A copy that speaks on a rented GPU. `standIn`: the voice of this Mac that it was copied from. */
    rented: z
        .object({
            accountId: z.string(),
            standIn: z.string().nullable(),
            /** Where the yes for its codes stands. Absent: the copy needed no such yes. */
            gate: sendSubjectSchema.optional(),
        })
        .optional(),
    /** Where its codes may go, for a voice whose recording is older than the library: see `sends.ts`. */
    sends: z.array(sendSchema).optional(),
});
export type LearnedVoice = z.infer<typeof learnedVoiceSchema>;

export interface VoiceWay {
    id: string;
    /** For a person. */
    title: string;
}

export interface VoiceNeeds {
    /** What has to be loaded to this Mac first: the parts of the model, and their bytes together. */
    missing: { bytes: number; parts: readonly { id: string; bytes: number }[] } | null;
    costs: "free" | "plan" | "money";
    ready: boolean;
    /** No load repairs it: a program of the service is not on this Mac. */
    blocked: boolean;
    /** One sentence for a person when it is not ready. */
    why: string | null;
}

/** What a learner made of a recording: small files that go into the folder of the voice. */
export interface LearnedParts {
    model: string;
    way: string;
    files: readonly { name: string; bytes: Uint8Array }[];
    held?: LearnedVoice["held"];
}

/** Seconds of speech. */
export interface RecordingLimits {
    min: number;
    max: number;
    /** For a person: "15 to 30 s". */
    best: string;
}

/** A part of a model that is loaded, and taken away, by itself. */
export interface VoiceModelPart {
    /** A way of the learner that has files has a part with its own id. */
    id: string;
    /** For a person. */
    title: string;
    about: string;
    /** `speaks`: every voice needs it. `choice`: a person can speak with it or not. `learns`: only learning needs it. */
    role: "speaks" | "choice" | "learns";
}

/** A model that learns voices and speaks with them on this Mac: what a person wants to know of it, and its files. */
export interface VoiceModel {
    /** What `LearnedVoice.model` and the settings call it. */
    readonly id: string;
    readonly maker: string;
    readonly licence: string;
    /** For a person: "800 million". */
    readonly parameters: string;
    readonly languages: string;
    /** Where its maker describes it. */
    readonly page: string;
    readonly about: string;
    /** The script that builds its programs on this Mac, and what that needs, for a person. */
    readonly build?: { script: string; about: string };
    readonly parts: readonly VoiceModelPart[];
    dir(): string;
    /** In bytes: the whole part, what of it is on this Mac, and what a load would bring. */
    size(part: string): { whole: number; here: number; missing: number };
    /** Only a caller with the yes of a person starts it. */
    load(part: string, input?: ModelLoad): Promise<void>;
    remove(part: string): Promise<void>;
}

export interface VoiceLearner {
    readonly provider: LearnedVoiceProvider & AIProviderType;
    readonly title: string;
    /** The first one is taken when none is named. */
    readonly ways: readonly VoiceWay[];
    /** The site that gets the recording. Absent: nothing leaves this Mac. The question to the person has to name it. */
    readonly sendsTo?: string;
    /** The account that a new voice is made with. A learner with `sendsTo` that learns has it. */
    account?(): Promise<{ id: string; name: string }>;
    /** False: it learns nothing itself, it only holds copies. */
    readonly learns?: false;
    /** Absent: the limits of `prepareRecording`. */
    readonly limits?: RecordingLimits;
    /** What stands in the way now, and what it costs. Nothing is loaded or sent by asking. */
    needs(way?: string): Promise<VoiceNeeds>;
    /** `recording` is a prepared file: see `prepareRecording`. Consent is asked above this, by `learnVoice`. */
    learn(input: {
        recording: string;
        /** For the list of a service that holds the voice. */
        name: string;
        language: string;
        way?: string;
        /** The account that a yes named. No other one gets the recording. */
        accountId?: string;
        signal?: AbortSignal;
        progress?(share: number | null, words: string): void;
    }): Promise<LearnedParts>;
    /** Absent: a service learns it, and nothing is loaded. */
    readonly model?: VoiceModel;
    /** Ends everything that the service keeps of it. */
    forget?(voice: LearnedVoice): Promise<void>;
}
