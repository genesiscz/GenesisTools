import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { PersonConsent } from "@genesiscz/utils/ai/voices/consent";
import { learnVoice } from "@genesiscz/utils/ai/voices/learn";
import { voiceLearner, voiceLearners } from "@genesiscz/utils/ai/voices/learners";
import { listLearnedVoices } from "@genesiscz/utils/ai/voices/store";
import type { LearnedVoice, LearnedVoiceProvider, VoiceLearner } from "@genesiscz/utils/ai/voices/types";
import { formatBytes } from "@genesiscz/utils/format";
import { z } from "zod";

/** A voice of his own: learned from a recording on this Mac. The terminal and the service go the same way. */

export const OWN_VOICE_PROVIDER: LearnedVoiceProvider = "zonos3";
export const OWN_VOICE_LANGUAGES = ["cs", "sk", "en"] as const;
export const OWN_VOICE_WAYS = ["fingerprint", "codes"] as const;
export type OwnVoiceWay = (typeof OWN_VOICE_WAYS)[number];

/** How a person reads the two ways. The first one is chosen until the owner has heard both. */
const WAY_FACES: Readonly<Record<OwnVoiceWay, { title: string; note: string | null }>> = {
    fingerprint: { title: "Quick: the sound of the voice", note: null },
    codes: { title: "Exact: the voice as it speaks in the recording", note: "The files can go again afterwards." },
};

/** For a window and a terminal alike: the driver's own reason names a build script. */
export const NO_LEARNER_PROGRAM = "The program that learns a voice is not on this Mac yet.";
const NO_SPEAKER_PROGRAM = "The program that speaks with a learned voice is not on this Mac yet.";

export const ownVoiceStateSchema = z.object({
    ways: z.array(
        z.object({
            id: z.enum(OWN_VOICE_WAYS),
            title: z.string(),
            note: z.string().nullable(),
            /** What has to be loaded to this Mac before this way can learn. */
            missing: z.object({ bytes: z.number(), size: z.string() }).nullable(),
        })
    ),
    ready: z.boolean(),
    /** One sentence for a person when nothing can be learned here. */
    why: z.string().nullable(),
});
export type OwnVoiceState = z.infer<typeof ownVoiceStateSchema>;

export const ownVoiceLearner = (): VoiceLearner => voiceLearner(OWN_VOICE_PROVIDER);

export async function ownVoiceState(learner: VoiceLearner = ownVoiceLearner()): Promise<OwnVoiceState> {
    let blocked = false;
    const ways = await Promise.all(
        OWN_VOICE_WAYS.map(async (id) => {
            const needs = await learner.needs(id);
            blocked ||= needs.blocked;
            const bytes = needs.missing?.bytes;
            return { id, ...WAY_FACES[id], missing: bytes ? { bytes, size: formatBytes(bytes) } : null };
        })
    );
    return { ways, ready: !blocked, why: blocked ? NO_LEARNER_PROGRAM : null };
}

/** The services whose learned voices cannot work here, because their program is not on this Mac. */
export async function blockedLearners(): Promise<ReadonlySet<string>> {
    const all = voiceLearners();
    const needs = await Promise.all(all.map((learner) => learner.needs()));
    return new Set(all.filter((_, at) => needs[at].blocked).map((learner) => learner.provider));
}

const isLearned = (provider: string) => voiceLearners().some((learner) => learner.provider === provider);
/** The id of a learned voice is its name and six random signs: see newVoiceId. */
const nameFromId = (id: string) => id.replace(/-[0-9a-f]{6}$/, "");

/** A person reads the name of a learned voice, never its id, also when the voice is gone. */
export function voiceLabel(provider: string, name: string): string {
    if (!isLearned(provider)) {
        return name;
    }

    return listLearnedVoices().find((voice) => voice.id === name)?.name ?? nameFromId(name);
}

/** Why a learned voice cannot speak here, or null. No other voice is ever taken in its place. */
export function learnedVoiceProblem(
    { provider, name }: { provider: string; name?: string },
    blocked: ReadonlySet<string>
): string | null {
    if (!name || !isLearned(provider)) {
        return null;
    }

    if (!listLearnedVoices().some((voice) => voice.id === name && voice.provider === provider)) {
        return `The voice "${nameFromId(name)}" is not on this Mac. Choose another voice.`;
    }

    return blocked.has(provider) ? NO_SPEAKER_PROGRAM : null;
}

/** An error of the driver or of ffmpeg, without the path and the name of the recording: it is logged and saved. */
export function withoutRecording(error: unknown, recording: string): Error {
    const message = error instanceof Error ? error.message : String(error);
    const hidden = [resolve(recording), recording, basename(recording)].reduce(
        (text, private_) => (private_.length > 2 ? text.split(private_).join("the recording") : text),
        message
    );
    const clean = new Error(hidden);
    clean.name = error instanceof Error ? error.name : clean.name;
    return clean;
}

/** One key for one recording and way, which says nothing about the file. */
export const learnKey = (recording: string, way: string) =>
    createHash("sha256")
        .update(`${way}\0${resolve(recording)}`)
        .digest("hex")
        .slice(0, 16);

export interface LearnOwnVoice {
    recording: string;
    name: string;
    language: string;
    way: OwnVoiceWay;
    consent: PersonConsent;
    /** The bytes that the person saw and said yes to. */
    loadsBytes: number;
    signal?: AbortSignal;
    progress?(share: number | null, words: string): void;
    learner?: VoiceLearner;
}

/** Refuses before anything is loaded: a missing file, a missing program, more to load than the person saw. */
export async function mayLearn({
    recording,
    way,
    loadsBytes,
    learner = ownVoiceLearner(),
}: Pick<LearnOwnVoice, "recording" | "way" | "loadsBytes" | "learner">): Promise<number> {
    if (!statSync(recording, { throwIfNoEntry: false })?.isFile()) {
        throw new Error("The recording is not there any more. Choose it again.");
    }

    const needs = await learner.needs(way);

    if (needs.blocked) {
        throw new Error(NO_LEARNER_PROGRAM);
    }

    const bytes = needs.missing?.bytes ?? 0;

    if (bytes > loadsBytes) {
        throw new Error(`It has to load ${formatBytes(bytes)} by now, more than you said yes to. Look again.`);
    }

    return bytes;
}

/** Loads what is missing and learns. The recording stays where it is and is not copied into our folders. */
export async function learnOwnVoice(input: LearnOwnVoice): Promise<LearnedVoice> {
    const { recording, name, language, way, consent, signal, progress } = input;
    const learner = input.learner ?? ownVoiceLearner();
    // A job writes down the command of each program that it starts, so ffmpeg is given a link with a name that says
    // nothing. A link, because the recording is not copied.
    const unnamed = mkdtempSync(join(tmpdir(), "gt-recording-"));

    try {
        const bytes = await mayLearn(input);

        if (bytes > 0) {
            progress?.(null, `Loading ${formatBytes(bytes)}`);
            await learner.files?.load(way, { signal });
        }

        const link = join(unnamed, `recording${extname(recording)}`);
        symlinkSync(resolve(recording), link);
        return await learnVoice({
            provider: OWN_VOICE_PROVIDER,
            recording: link,
            name,
            language,
            way,
            consent,
            signal,
            progress,
            learner,
        });
    } catch (error) {
        signal?.throwIfAborted();
        throw withoutRecording(error, recording);
    } finally {
        rmSync(unnamed, { recursive: true, force: true });
    }
}
