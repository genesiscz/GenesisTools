import type { AIProviderType } from "@genesiscz/utils/config/ai.types";
import { z } from "zod";

/** The services that learn a voice. A new one is one file, one row in `learners.ts` and one name here. */
export type LearnedVoiceProvider = "zonos3";

/** The folder name of a learned voice. It goes into paths, so it has no dots and no separators. */
export const LEARNED_VOICE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const CONSENT_KINDS = ["own-voice", "written-consent"] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

/** The file `<ai data>/voices/<id>/voice.json`. The recording itself is not kept. */
export const learnedVoiceSchema = z.object({
    version: z.literal(1),
    id: z.string().regex(LEARNED_VOICE_ID),
    name: z.string().min(1),
    provider: z.enum(["zonos3"]),
    model: z.string(),
    /** How the service learned it: one of `VoiceLearner.ways`. */
    way: z.string(),
    language: z.string(),
    learnedAt: z.string(),
    recording: z.object({ sha256: z.string(), seconds: z.number() }),
    consent: z.object({ by: z.literal("person"), kind: z.enum(CONSENT_KINDS), at: z.string() }),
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
}

/** The files that a way of learning needs on this Mac and that can go again afterwards. */
export interface VoiceLearnerFiles {
    load(
        way?: string,
        input?: { signal?: AbortSignal; onFile?: (file: { path: string }, place: number, of: number) => void }
    ): Promise<void>;
    /** Takes away only the files that learning needs, never those that speak. */
    remove(way?: string): Promise<void>;
}

export interface VoiceLearner {
    readonly provider: LearnedVoiceProvider & AIProviderType;
    readonly title: string;
    /** The first one is taken when none is named. */
    readonly ways: readonly VoiceWay[];
    /** What stands in the way now, and what it costs. Nothing is loaded or sent by asking. */
    needs(way?: string): Promise<VoiceNeeds>;
    /** `recording` is a prepared file: see `prepareRecording`. Consent is asked above this, by `learnVoice`. */
    learn(input: {
        recording: string;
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
