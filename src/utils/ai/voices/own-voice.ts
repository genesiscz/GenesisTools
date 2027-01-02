import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { everyPercent, modelSize } from "@genesiscz/utils/ai/local/artifacts/model-files";
import { logger } from "@genesiscz/utils/logger";
import type { PersonConsent } from "./consent";
import { assertPersonConsent } from "./consent";
import { fitRecording } from "./fit";
import { learnVoice } from "./learn";
import { voiceLearner, voiceLearners } from "./learners";
import { AT_MOST_SEC } from "./reading";
import {
    getRecording,
    type RecordingSource,
    type RecordingText,
    saveRecording,
    type VoiceRecording,
} from "./recordings";
import type { OwnVoiceState, OwnVoiceWay } from "./schemas";
import { OWN_VOICE_WAYS } from "./schemas";
import { assertMaySendRecording, keptRecordingOf, SendNotAllowed } from "./sends";
import { isServiceOn } from "./services";
import { listLearnedVoices, spokenName } from "./store";
import type { LearnedVoice, LearnedVoiceProvider, VoiceLearner } from "./types";

/** A voice of his own, learned from a recording. The terminal and the window go the same way. */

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
    zyphra: {
        provider: "zyphra",
        way: "zyphra",
        title: "ZONOS3-Small: learned at the service",
        short: "ZONOS3-Small",
        note: "Each sentence that it speaks costs money.",
    },
};

export type LearnerOf = (provider: LearnedVoiceProvider) => VoiceLearner;
export const learnerOfWay = (way: OwnVoiceWay, learnerOf: LearnerOf = voiceLearner): VoiceLearner =>
    learnerOf(WAYS[way].provider);

/** Two voices of one recording stand in one menu, so each one says how it was learned. */
export const voiceNameOf = ({ name, way, among }: { name: string; way: OwnVoiceWay; among: readonly OwnVoiceWay[] }) =>
    among.length > 1 ? `${name} (${WAYS[way].short})` : name;

/** How a voice was learned, in one word: "exact". */
export const wayOf = ({ provider, way }: Pick<LearnedVoice, "provider" | "way">): string =>
    Object.values(WAYS).find((row) => row.provider === provider && row.way === way)?.short ?? way;

/** For a window and a terminal alike: the driver's own reason names a build script. */
export const NO_LEARNER_PROGRAM = "The program that learns a voice is not on this Mac yet.";
const NO_SPEAKER_PROGRAM = "The program that speaks with a learned voice is not on this Mac yet.";

/** The driver of this Mac names a build script, so its reason is said in our words. */
const blockedWhy = ({ sendsTo }: VoiceLearner, why: string | null) => (sendsTo && why ? why : NO_LEARNER_PROGRAM);

function hintOf({ limits, sendsTo }: VoiceLearner): string {
    const place = sendsTo
        ? `The recording is sent to ${sendsTo}. It is also kept in your library of recordings.`
        : "The recording is kept in your library of recordings, where you can remove it.";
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
                learner: learner.title,
                note,
                hint: hintOf(learner),
                sendsTo: learner.sendsTo ?? null,
                missing: missing ? { bytes: missing.bytes, size: modelSize(missing.bytes) } : null,
                why: blocked ? blockedWhy(learner, why) : null,
            };
        })
    );
    return { ways };
}

/** The drivers that keep their voices on this Mac. A service keeps its own, beside voices that nobody learned here. */
export const localLearners = () => voiceLearners().filter(({ sendsTo }) => !sendsTo);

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
    /** The library id of the recording, when it is one. It is not saved a second time. */
    from?: string;
    /** Whose voice it is, when the voice has a longer name. */
    person?: string;
    /** Where a recording came from that the library does not have yet. A file, when nobody says. */
    source?: RecordingSource;
    text?: RecordingText;
}

/** Whether there is a file. What the system says about one that it cannot look at holds the path, so it is not passed on. */
function isFile(recording: string): boolean {
    try {
        return statSync(recording, { throwIfNoEntry: false })?.isFile() === true;
    } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : null;
        logger.warn({ code }, "[voices] the recording cannot be looked at");
        throw new Error("This recording cannot be opened. Choose another file.");
    }
}

/** Refuses a service that is off and a program that is not here. It answers with the bytes that have to be loaded first. */
export async function mayUseWay({ way, learner = learnerOfWay(way) }: Pick<LearnOwnVoice, "way" | "learner">) {
    if (learner.sendsTo && !isServiceOn(WAYS[way].provider)) {
        throw new Error(`${learner.title} is off. A person turns it on in the Voices window.`);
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

    assertLoads(bytes, loadsBytes);
    return bytes;
}

/** A person said yes to a size, and never to more. */
export function assertLoads(bytes: number, loadsBytes: number): void {
    if (bytes > loadsBytes) {
        throw new Error(`It has to load ${modelSize(bytes)} by now, more than you said yes to. Look again.`);
    }
}

/** What several ways load together. A part that two of them need is loaded once. */
export async function loadsTogether(wanted: readonly Pick<WantedWay, "way" | "learner">[]): Promise<number> {
    const needs = await Promise.all(wanted.map(({ way, learner }) => learner.needs(WAYS[way].way)));
    const parts = needs.flatMap(({ missing }, at) =>
        (missing?.parts ?? []).map(({ id, bytes }): [string, number] => [`${wanted[at].learner.provider}/${id}`, bytes])
    );
    return [...new Map(parts).values()].reduce((sum, bytes) => sum + bytes, 0);
}

/** The recording in the library: the one that `from` names, or this file, which is kept from now on. */
async function keptRecording(input: LearnOwnVoice): Promise<VoiceRecording> {
    const { recording, name, language, consent, signal } = input;

    if (input.from) {
        return getRecording(input.from);
    }

    const saved = await saveRecording({
        file: recording,
        person: input.person ?? name,
        owner: consent.kind === "own-voice",
        language,
        text: input.text,
        consent,
        source: input.source ?? { kind: "file", fileName: basename(recording) },
        signal,
    });
    return saved.recording;
}

/** Loads what is missing and learns. The recording is kept in the library first, so a learning that fails keeps it. */
export async function learnOwnVoice(input: LearnOwnVoice): Promise<LearnedVoice> {
    const { recording, name, language, way, consent, signal, progress } = input;
    const learner = input.learner ?? learnerOfWay(way);
    // A job writes down the command of each program that it starts, so ffmpeg is given a link with a name that says
    // nothing. A link, because the recording is not copied.
    const unnamed = mkdtempSync(join(tmpdir(), "gt-recording-"));

    try {
        const bytes = await mayLearn(input);
        assertPersonConsent(consent, learner.sendsTo);
        // A copy of a recording of meetings is found by its bytes, before anything is kept or loaded.
        if (learner.sendsTo) {
            await assertMaySendRecording(await keptRecordingOf({ recording, from: input.from }), learner);
        }

        const kept = await keptRecording(input);

        if (bytes > 0) {
            const words = `Loading ${modelSize(bytes)}`;
            progress?.(null, words);
            const { missing } = await learner.needs(WAYS[way].way);
            let before = 0;

            for (const part of missing?.parts ?? []) {
                await learner.model?.load(part.id, {
                    signal,
                    onBytes: everyPercent((share) => progress?.((before + share * part.bytes) / bytes, words)),
                });
                before += part.bytes;
            }
        }

        const link = join(unnamed, `recording${extname(recording)}`);
        const atMost = learner.limits?.max ?? AT_MOST_SEC;

        if (kept.source.kind === "meetings" && kept.text.pieces && kept.seconds > atMost) {
            const fitted = fitRecording(readFileSync(recording), kept.text.pieces, atMost);
            writeFileSync(link, fitted, { mode: 0o600 });
        } else {
            symlinkSync(resolve(recording), link);
        }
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
            recordingId: kept.id,
        });
    } catch (error) {
        signal?.throwIfAborted();

        // It names no path, and its question is what a surface shows.
        if (error instanceof SendNotAllowed) {
            throw error;
        }

        throw withoutRecording(error, recording);
    } finally {
        rmSync(unnamed, { recursive: true, force: true });
    }
}

/** A way that is ready to be learned: its driver, and the bytes that it still has to load. */
export interface WantedWay {
    way: OwnVoiceWay;
    learner: VoiceLearner;
    loadsBytes: number;
}

export interface LearnedWays {
    voices: LearnedVoice[];
    failed: { way: OwnVoiceWay; why: string }[];
}

/** One voice for each way. One way that fails takes nothing from the others. */
export async function learnEachWay({
    wanted,
    among,
    name,
    signal,
    ...rest
}: Pick<
    LearnOwnVoice,
    "recording" | "name" | "language" | "consent" | "signal" | "progress" | "from" | "source" | "text"
> & {
    wanted: readonly WantedWay[];
    /** All the ways that he chose, for the names. */
    among: readonly OwnVoiceWay[];
}): Promise<LearnedWays> {
    const [voices, failed]: [LearnedWays["voices"], LearnedWays["failed"]] = [[], []];

    for (const { way, learner, loadsBytes } of wanted) {
        try {
            const called = voiceNameOf({ name, way, among });
            const voice = { ...rest, name: called, person: name, way, learner, loadsBytes, signal };
            voices.push(await learnOwnVoice(voice));
        } catch (error) {
            signal?.throwIfAborted();
            failed.push({ way, why: error instanceof Error ? error.message : String(error) });
        }
    }

    return { voices, failed };
}
