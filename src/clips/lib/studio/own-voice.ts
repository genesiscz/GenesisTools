import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { everyPercent } from "@genesiscz/utils/ai/local/artifacts/model-files";
import type { PersonConsent } from "@genesiscz/utils/ai/voices/consent";
import { learnVoice } from "@genesiscz/utils/ai/voices/learn";
import { voiceLearner, voiceLearners } from "@genesiscz/utils/ai/voices/learners";
import { listLearnedVoices, spokenName } from "@genesiscz/utils/ai/voices/store";
import type { LearnedVoice, LearnedVoiceProvider, VoiceLearner } from "@genesiscz/utils/ai/voices/types";
import { formatBytes } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { isServiceOn } from "./voice-services";

/** A voice of his own, learned from a recording. The terminal and the service go the same way. */

export const OWN_VOICE_LANGUAGES = ["cs", "sk", "en"] as const;

/** A video can be in any language, and a voice learns only some. "cs-CZ" is Czech. */
export function ownVoiceLanguage(language: string): (typeof OWN_VOICE_LANGUAGES)[number] {
    const short = language.slice(0, 2);
    const known = OWN_VOICE_LANGUAGES.find((code) => code === short);

    if (!known) {
        const name = new Intl.DisplayNames(["en"], { type: "language" }).of(short) ?? short;
        throw new Error(`A voice can be made for Czech, Slovak and English, not for ${name}.`);
    }

    return known;
}

export const OWN_VOICE_WAYS = ["fingerprint", "codes", "elevenlabs"] as const;
export type OwnVoiceWay = (typeof OWN_VOICE_WAYS)[number];

/** Which driver a way belongs to, and how a person reads it. The first one is chosen until the owner has heard more. */
const WAYS: Readonly<
    Record<
        OwnVoiceWay,
        { provider: LearnedVoiceProvider; way: string; title: string; short: string; note: string | null }
    >
> = {
    fingerprint: {
        provider: "zonos3",
        way: "fingerprint",
        title: "Quick: the sound of the voice",
        short: "quick",
        note: null,
    },
    codes: {
        provider: "zonos3",
        way: "codes",
        title: "Exact: the voice as it speaks in the recording",
        short: "exact",
        note: "The files can go again afterwards.",
    },
    elevenlabs: {
        provider: "elevenlabs",
        way: "instant",
        title: "ElevenLabs: learned at the service",
        short: "ElevenLabs",
        note: "Takes one of the voices of your plan there.",
    },
};

export type LearnerOf = (provider: LearnedVoiceProvider) => VoiceLearner;
export const learnerOfWay = (way: OwnVoiceWay, learnerOf: LearnerOf = voiceLearner): VoiceLearner =>
    learnerOf(WAYS[way].provider);

/** Two voices of one recording stand in one menu, so each one says how it was learned. */
export const voiceNameOf = ({ name, way, among }: { name: string; way: OwnVoiceWay; among: readonly OwnVoiceWay[] }) =>
    among.length > 1 ? `${name} (${WAYS[way].short})` : name;

/** For a window and a terminal alike: the driver's own reason names a build script. */
export const NO_LEARNER_PROGRAM = "The program that learns a voice is not on this Mac yet.";
const NO_SPEAKER_PROGRAM = "The program that speaks with a learned voice is not on this Mac yet.";

export const ownVoiceStateSchema = z.object({
    ways: z.array(
        z.object({
            id: z.enum(OWN_VOICE_WAYS),
            title: z.string(),
            note: z.string().nullable(),
            /** What a good recording is, and where it goes. */
            hint: z.string(),
            /** The site that gets the recording, which the consent has to name. Null: it stays on this Mac. */
            sendsTo: z.string().nullable(),
            /** What has to be loaded to this Mac before this way can learn. */
            missing: z.object({ bytes: z.number(), size: z.string() }).nullable(),
            /** One sentence for a person when this way cannot learn here. */
            why: z.string().nullable(),
        })
    ),
    /** What the ways of this Mac have loaded only to learn. It can go, and the next voice loads it again. */
    learningFiles: z.object({ bytes: z.number(), size: z.string() }).nullable(),
});
export type OwnVoiceState = z.infer<typeof ownVoiceStateSchema>;

/** The driver of this Mac names a build script, so its reason is said in our words. */
const blockedWhy = ({ sendsTo }: VoiceLearner, why: string | null) => (sendsTo && why ? why : NO_LEARNER_PROGRAM);

function hintOf({ limits, sendsTo }: VoiceLearner): string {
    const place = sendsTo ? `The recording is sent to ${sendsTo}.` : "The recording is not kept.";
    return `${limits?.best ?? "20 to 30 seconds"} in a quiet room, without music. ${place}`;
}

/** The ways that a person can choose now. A service that is off is not among them. */
export async function ownVoiceState(learnerOf: LearnerOf = voiceLearner): Promise<OwnVoiceState> {
    const offered = OWN_VOICE_WAYS.map((id) => ({ id, ...WAYS[id], learner: learnerOf(WAYS[id].provider) })).filter(
        ({ learner, provider }) => !learner.sendsTo || isServiceOn(provider)
    );
    const ways = await Promise.all(
        offered.map(async ({ id, way, title, note, learner }) => {
            const { missing, blocked, why } = await learner.needs(way);
            return {
                id,
                title,
                note,
                hint: hintOf(learner),
                sendsTo: learner.sendsTo ?? null,
                missing: missing ? { bytes: missing.bytes, size: formatBytes(missing.bytes) } : null,
                why: blocked ? blockedWhy(learner, why) : null,
            };
        })
    );
    return { ways, learningFiles: learningFiles(learnerOf) };
}

/** The drivers that keep their voices on this Mac. A service keeps its own, beside voices that nobody learned here. */
const localLearners = () => voiceLearners().filter(({ sendsTo }) => !sendsTo);

export function learningFiles(learnerOf: LearnerOf = voiceLearner): OwnVoiceState["learningFiles"] {
    const bytes = localLearners().reduce((sum, { provider }) => sum + (learnerOf(provider).files?.bytesHere() ?? 0), 0);
    return bytes > 0 ? { bytes, size: formatBytes(bytes) } : null;
}

/** To the trash of tools rm. The learned voices stay and speak. */
export async function removeLearningFiles(learnerOf: LearnerOf = voiceLearner): Promise<void> {
    await Promise.all(localLearners().map(({ provider }) => learnerOf(provider).files?.remove()));
}

/** The drivers whose learned voices cannot work here, because their program is not on this Mac. */
export async function blockedLearners(): Promise<ReadonlySet<string>> {
    const all = localLearners();
    const needs = await Promise.all(all.map((learner) => learner.needs()));
    return new Set(all.filter((_, at) => needs[at].blocked).map((learner) => learner.provider));
}

const isLocal = (provider: string) => localLearners().some((learner) => learner.provider === provider);
/** The id of a learned voice is its name and six random signs: see newVoiceId. */
const nameFromId = (id: string) => id.replace(/-[0-9a-f]{6}$/, "");

/** The learned voice that a video names, or undefined for every other voice and for one that is gone. */
export const learnedVoice = (provider: string, name: string): LearnedVoice | undefined =>
    listLearnedVoices().find((voice) => voice.provider === provider && spokenName(voice) === name);

/** A person reads the name of a learned voice, never its id, also when the voice is gone. */
export const voiceLabel = (provider: string, name: string): string =>
    learnedVoice(provider, name)?.name ?? (isLocal(provider) ? nameFromId(name) : name);

/** Why a learned voice cannot speak here, or null. No other voice is ever taken in its place. */
export function learnedVoiceProblem(
    { provider, name }: { provider: string; name?: string },
    blocked: ReadonlySet<string>
): string | null {
    // A service that holds a voice says itself when it is gone.
    if (!name || !isLocal(provider)) {
        return null;
    }

    if (!learnedVoice(provider, name)) {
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

/** Whether there is a file. What the system says about one that it cannot look at holds the path, so it is not passed on. */
function isFile(recording: string): boolean {
    try {
        return statSync(recording, { throwIfNoEntry: false })?.isFile() === true;
    } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : null;
        logger.warn({ code }, "[clips-voice] the recording cannot be looked at");
        throw new Error("This recording cannot be opened. Choose another file.");
    }
}

/** Refuses a service that is off and a program that is not here. It answers with the bytes that have to be loaded first. */
export async function mayUseWay({ way, learner = learnerOfWay(way) }: Pick<LearnOwnVoice, "way" | "learner">) {
    if (learner.sendsTo && !isServiceOn(WAYS[way].provider)) {
        throw new Error(`${learner.title} is off. A person turns it on in the settings of Clips.`);
    }

    const needs = await learner.needs(WAYS[way].way);

    if (needs.blocked) {
        throw new Error(blockedWhy(learner, needs.why));
    }

    return needs.missing?.bytes ?? 0;
}

/** Refuses before anything is loaded: a missing file, a service that is off, more to load than the person saw. */
export async function mayLearn({
    recording,
    way,
    loadsBytes,
    learner = learnerOfWay(way),
}: Pick<LearnOwnVoice, "recording" | "way" | "loadsBytes" | "learner">): Promise<number> {
    if (!isFile(recording)) {
        throw new Error("The recording is not there any more. Choose it again.");
    }

    const bytes = await mayUseWay({ way, learner });

    if (bytes > loadsBytes) {
        throw new Error(`It has to load ${formatBytes(bytes)} by now, more than you said yes to. Look again.`);
    }

    return bytes;
}

/** Loads what is missing and learns. The recording stays where it is and is not copied into our folders. */
export async function learnOwnVoice(input: LearnOwnVoice): Promise<LearnedVoice> {
    const { recording, name, language, way, consent, signal, progress } = input;
    const learner = input.learner ?? learnerOfWay(way);
    // A job writes down the command of each program that it starts, so ffmpeg is given a link with a name that says
    // nothing. A link, because the recording is not copied.
    const unnamed = mkdtempSync(join(tmpdir(), "gt-recording-"));

    try {
        const bytes = await mayLearn(input);

        if (bytes > 0) {
            const words = `Loading ${formatBytes(bytes)}`;
            progress?.(null, words);
            await learner.files?.load(WAYS[way].way, {
                signal,
                onBytes: everyPercent((share) => progress?.(share, words)),
            });
        }

        const link = join(unnamed, `recording${extname(recording)}`);
        symlinkSync(resolve(recording), link);
        return await learnVoice({
            provider: WAYS[way].provider,
            recording: link,
            name,
            language,
            way: WAYS[way].way,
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
