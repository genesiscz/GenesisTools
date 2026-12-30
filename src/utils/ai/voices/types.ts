import type { AIProviderType } from "@genesiscz/utils/config/ai.types";
import { z } from "zod";
import type { ModelLoad } from "../local/artifacts/model-files";

/** The services that learn a voice. A new one is one file, one row in `learners.ts` and one name here. */
export const LEARNED_VOICE_PROVIDERS = ["zonos3", "elevenlabs"] as const;
export type LearnedVoiceProvider = (typeof LEARNED_VOICE_PROVIDERS)[number];

/** The folder name of a learned voice. It goes into paths, so it has no dots and no separators. */
export const LEARNED_VOICE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const CONSENT_KINDS = ["own-voice", "written-consent"] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

/** The file `<ai data>/voices/<id>/voice.json`. The recording itself is not kept. */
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
    recording: z.object({ sha256: z.string(), seconds: z.number() }),
    consent: z.object({
        by: z.literal("person"),
        kind: z.enum(CONSENT_KINDS),
        at: z.string(),
        /** Where the recording was sent, as the person read it in the question. Absent: it stayed on this Mac. */
        sendsTo: z.string().optional(),
    }),
    /** A voice that a service holds: nothing of it is on this Mac, and it speaks only through this account. */
    held: z.object({ accountId: z.string(), voiceId: z.string() }).optional(),
});
export type LearnedVoice = z.infer<typeof learnedVoiceSchema>;

export interface VoiceWay {
    id: string;
    /** For a person. */
    title: string;
}

export interface VoiceNeeds {
    /** What has to be loaded to this Mac first. */
    missing: { bytes: number } | null;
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

/** The files that a way of learning needs on this Mac and that can go again afterwards. */
export interface VoiceLearnerFiles {
    load(way?: string, input?: ModelLoad): Promise<void>;
    /** What `remove` would free now. */
    bytesHere(): number;
    /** Takes away only the files that learning needs, never those that speak. */
    remove(): Promise<void>;
}

export interface VoiceLearner {
    readonly provider: LearnedVoiceProvider & AIProviderType;
    readonly title: string;
    /** The first one is taken when none is named. */
    readonly ways: readonly VoiceWay[];
    /** The site that gets the recording. Absent: nothing leaves this Mac. The question to the person has to name it. */
    readonly sendsTo?: string;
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
        signal?: AbortSignal;
        progress?(share: number | null, words: string): void;
    }): Promise<LearnedParts>;
    /** Absent: the service has nothing to load. */
    readonly files?: VoiceLearnerFiles;
    /** Ends everything that the service keeps of it. */
    forget?(voice: LearnedVoice): Promise<void>;
}
