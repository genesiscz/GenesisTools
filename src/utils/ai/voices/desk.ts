import { randomBytes } from "node:crypto";
import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rememberVoice } from "@genesiscz/utils/ai/media/voice-prints";
import { speechEngineFor } from "@genesiscz/utils/ai/providers/speech-engines";
import { logger } from "@genesiscz/utils/logger";
import { AiConfigStore } from "../config/AiConfigStore";
import { personConsent } from "./consent";
import { meetingPeople, meetingSampleReader, ownerPieces, recordingFromPieces } from "./from-meetings";
import { canCopyToGpu, rentedRows } from "./gpu-rows";
import { voiceLearner } from "./learners";
import { loadModelPart, type ModelPart, partTitle, removeModelPart, voiceModels } from "./models";
import {
    blockedLearners,
    type LearnedWays,
    type LearnerOf,
    learnEachWay,
    learnedVoiceProblem,
    learnerOfWay,
    mayLearn,
    ownVoiceState,
    wayOf,
} from "./own-voice";
import { AT_MOST_SEC, LANGUAGE_NAMES, LONG_ENOUGH_SEC, READ_THIS, SAMPLES } from "./reading";
import { SPEECH_AT_LEAST_SEC } from "./recording";
import {
    getRecording,
    listRecordings,
    type RecordingSource,
    type RecordingText,
    recordingSound,
    voicesOfRecording,
} from "./recordings";
import { endVoice, sayProfiles } from "./say-voice";
import {
    type LearnedVoiceRow,
    type LearningNow,
    type LearnVoiceArgs,
    type LoadingNow,
    type MeetingPeople,
    OWN_VOICE_LANGUAGES,
    type OwnVoiceLanguage,
    type RecordingRow,
    type RentedRow,
    type SendQuestionsArgs,
    type SendRow,
    type SendYesArgs,
    type VoicesState,
} from "./schemas";
import {
    allowSend,
    assertMaySendRecording,
    copySend,
    keptRecordingOf,
    recordingSend,
    type SendQuestion,
    takeBackSend,
} from "./sends";
import { voiceServices } from "./services";
import { getLearnedVoice, listLearnedVoices, spokenName, voiceDir } from "./store";
import type { LearnedVoice, Send } from "./types";
import { wakingNow } from "./waking";

/** What the Voices window does. It runs in the service of the app, one for all windows of this Mac. */

let learning: LearningNow | null = null;
let loading: LoadingNow | null = null;
let stopping = new AbortController();

/** A voice is learned with the files that a load brings, so one of the two waits for the other. */
function assertNothingRuns(): void {
    if (learning) {
        throw new Error(`The voice "${learning.name}" is being made. Wait until it is ready.`);
    }

    if (loading) {
        throw new Error(`"${loading.title}" is being loaded. Wait until it is here.`);
    }
}

/** A voice is learned in one of these. Another word in its file, which somebody wrote by hand, is read as English. */
const languageOf = ({ language }: { language: string }): OwnVoiceLanguage =>
    OWN_VOICE_LANGUAGES.find((code) => code === language) ?? "en";

function rowOf(voice: LearnedVoice, blocked: ReadonlySet<string>, gpu: Map<string, RentedRow>): LearnedVoiceRow {
    const { id, name, learnedAt, held, rented, provider, model } = voice;
    const languageCode = languageOf(voice);
    const problem = learnedVoiceProblem({ provider, name: spokenName(voice) }, blocked);
    return {
        id,
        name,
        way: wayOf(voice),
        learner: voiceLearner(provider).title,
        provider,
        model,
        language: LANGUAGE_NAMES[languageCode],
        languageCode,
        learnedAt,
        heldAt: held || rented ? voiceLearner(provider).title : null,
        canListen: !held && !rented && problem === null,
        problem,
        canCopy: canCopyToGpu(voice),
        rented: gpu.get(id) ?? null,
    };
}

const FROM_WORDS: Record<RecordingSource["kind"], string> = {
    microphone: "Microphone",
    file: "A file",
    meetings: "Your meetings",
};

const sendRows = (sends: readonly Send[] | undefined, names: ReadonlyMap<string, string>): SendRow[] =>
    (sends ?? []).map((send) => ({ ...send, account: names.get(send.accountId) ?? send.accountId }));

async function accountNames(): Promise<Map<string, string>> {
    return new Map((await AiConfigStore.readOnly()).accounts().map(({ id, name }) => [id, name]));
}

function recordingRows(names: ReadonlyMap<string, string>): RecordingRow[] {
    const voices = listLearnedVoices();
    return listRecordings()
        .reverse()
        .map((record) => {
            const { id, person, owner, recordedAt, savedAt, seconds, source, text } = record;
            const languageCode = languageOf(record);
            return {
                id,
                person,
                owner,
                language: LANGUAGE_NAMES[languageCode],
                languageCode,
                recordedAt,
                savedAt,
                seconds,
                from: source.kind === "file" ? `File ${source.fileName}` : FROM_WORDS[source.kind],
                fromMeetings: source.kind === "meetings",
                sends: sendRows(record.sends, names),
                text: text.full,
                path: recordingSound(record),
                voices: voicesOfRecording(record, voices).map(({ name }) => name),
            };
        });
}

function meetingsState(): MeetingPeople {
    try {
        return { people: meetingPeople(), problem: null };
    } catch (error) {
        logger.warn({ error }, "[voices] the voice samples of meetings cannot be read");
        return { people: [], problem: "The voice samples of meetings cannot be read." };
    }
}

export async function voicesState(
    learnerOf: LearnerOf = voiceLearner,
    { meetings = false }: { meetings?: boolean } = {}
): Promise<VoicesState> {
    const [blocked, { ways }, models, services, profiles] = await Promise.all([
        blockedLearners(),
        ownVoiceState(learnerOf),
        voiceModels(learnerOf),
        voiceServices(),
        sayProfiles(),
    ]);
    const learned = listLearnedVoices();
    const names = await accountNames();
    const waking = wakingNow();
    const gpu = await rentedRows({
        voices: learned,
        starting: waking ? { id: waking.name, words: waking.words } : null,
    });
    return {
        // The newest one stands first: it is the one that he just made.
        voices: learned.reverse().map((voice) => rowOf(voice, blocked, gpu)),
        recordings: recordingRows(names),
        voiceSends: learned.flatMap(({ id, name, sends }) =>
            sends?.length ? [{ voiceId: id, name, sends: sendRows(sends, names) }] : []
        ),
        meetings: meetings ? meetingsState() : null,
        ways,
        models,
        services,
        profiles,
        reading: OWN_VOICE_LANGUAGES.map((language) => ({
            language,
            title: LANGUAGE_NAMES[language],
            lines: [...READ_THIS[language]],
            sample: SAMPLES[language],
        })),
        speech: { atLeast: SPEECH_AT_LEAST_SEC, enough: LONG_ENOUGH_SEC, atMost: AT_MOST_SEC },
        learning,
        loading,
        waking,
    };
}

/**
 * Learns one voice for each way that a person chose. The caller has made sure that a person asks. Everything that can be
 * refused is refused before the first byte is loaded.
 */
export async function learnAtDesk({
    args: { recording: given, name, language, ways, consent: kind, from, source: came, readAloud },
    signal,
    told = () => {},
    learnerOf = voiceLearner,
}: {
    args: LearnVoiceArgs;
    signal?: AbortSignal;
    told?(now: LearningNow): void;
    learnerOf?: LearnerOf;
}): Promise<LearnedWays> {
    assertNothingRuns();
    const recording = from ? recordingSound(getRecording(from)) : given;
    const source: RecordingSource | undefined = came === "microphone" ? { kind: "microphone" } : undefined;
    const text: RecordingText | undefined =
        readAloud && came === "microphone" ? { full: READ_THIS[language].join(" "), from: "read-aloud" } : undefined;
    const stop = stoppedWith(signal);
    const tell = (words: string, share: number | null = null) => {
        learning = { name, words, share };
        told(learning);
    };
    tell("Looking at the recording");

    try {
        const wanted = ways.map(({ id: way, loadsBytes, sendsTo }) => {
            const learner = learnerOfWay(way, learnerOf);

            if ((learner.sendsTo ?? null) !== sendsTo) {
                throw new Error("The recording would go to another place than the one you saw. Look again.");
            }

            return { way, loadsBytes, learner };
        });

        for (const way of wanted) {
            await mayLearn({ recording, ...way });

            if (way.learner.sendsTo) {
                await assertMaySendRecording(await keptRecordingOf({ recording, from }), way.learner);
            }
        }

        const learned: LearnedWays = { voices: [], failed: [] };

        for (const sendsTo of new Set(wanted.map(({ learner }) => learner.sendsTo))) {
            const { voices, failed } = await learnEachWay({
                recording,
                name,
                language,
                wanted: wanted.filter(({ learner }) => learner.sendsTo === sendsTo),
                among: ways.map(({ id }) => id),
                consent: personConsent({ kind, sendsTo, agent: null }),
                signal: stop,
                progress: (share, words) => tell(words, share),
                from,
                source,
                text,
            });
            learned.voices.push(...voices);
            learned.failed.push(...failed);
        }

        return learned;
    } finally {
        learning = null;
    }
}

/** What the window has to ask before it goes on. Nothing is sent and nothing is stored. */
export async function sendQuestionsAtDesk(
    { recording, from, ways = [], voice }: SendQuestionsArgs,
    learnerOf: LearnerOf = voiceLearner
): Promise<{ questions: SendQuestion[] }> {
    if (voice) {
        const send = await copySend(voice);
        return { questions: send.kind === "ask" ? [send.question] : [] };
    }

    const path = from ? recordingSound(getRecording(from)) : recording;

    if (!path) {
        throw new Error("Name a recording or a voice.");
    }

    const questions = new Map<string, SendQuestion>();

    for (const way of ways) {
        const learner = learnerOfWay(way, learnerOf);

        if (!learner.sendsTo) {
            continue;
        }

        const { question } = await recordingSend(await keptRecordingOf({ recording: path, from }), learner);

        if (question) {
            questions.set(question.site, question);
        }
    }

    return { questions: [...questions.values()] };
}

/** The caller has made sure that a person asks. */
export function allowSendAtDesk(args: SendYesArgs): void {
    // The kind is not stored with this yes: whose voice it is stays with the consent to learn or copy it.
    allowSend(args, personConsent({ kind: "own-voice", sendsTo: args.site, agent: null }));
}

export function takeBackSendAtDesk({ subject, id, site, accountId }: SendYesArgs): void {
    takeBackSend({ kind: subject, id }, { site, accountId });
}

/** Ends the learning or the load that runs, in whichever window it was started. What is loaded already stays. */
export function stopAtDesk(): void {
    stopping.abort(new Error(loading ? "You stopped it. Nothing was loaded." : "You stopped it. No voice was made."));
}

function stoppedWith(signal: AbortSignal | undefined): AbortSignal {
    stopping = new AbortController();
    return signal ? AbortSignal.any([signal, stopping.signal]) : stopping.signal;
}

/** Loads a part of a model. The caller has made sure that a person asks, and gives the bytes that he saw. */
export async function loadPartAtDesk({
    args: { model, part, loadsBytes },
    signal,
    told = () => {},
    learnerOf = voiceLearner,
}: {
    args: ModelPart & { loadsBytes: number };
    signal?: AbortSignal;
    told?(now: LoadingNow): void;
    learnerOf?: LearnerOf;
}): Promise<void> {
    assertNothingRuns();
    const title = partTitle({ model, part }, learnerOf);
    const stop = stoppedWith(signal);
    const tell = (share: number | null, words: string) => {
        loading = { model, part, title, words, share };
        told(loading);
    };
    tell(null, "Loading");

    try {
        await loadModelPart({ model, part, loadsBytes, signal: stop, progress: tell, learnerOf });
    } catch (error) {
        stop.throwIfAborted();
        throw error;
    } finally {
        loading = null;
    }
}

export async function forgetAtDesk(id: string, learnerOf: LearnerOf = voiceLearner): Promise<void> {
    await endVoice({ id, learner: learnerOf(getLearnedVoice(id).provider) });
}

export async function removePartAtDesk(which: ModelPart, learnerOf: LearnerOf = voiceLearner): Promise<void> {
    assertNothingRuns();
    await removeModelPart(which, learnerOf);
}

/**
 * Takes your own voice out of the confirmed samples of meetings into one recording of the library. The caller has made
 * sure that a person asks.
 */
export async function collectFromMeetingsAtDesk({
    language,
    person,
}: {
    language: OwnVoiceLanguage;
    person?: string;
}): Promise<{ id: string; pieces: number; seconds: number }> {
    assertNothingRuns();
    const pieces = await ownerPieces({ reader: await meetingSampleReader() });
    const name = person || meetingPeople().find(({ owner }) => owner)?.name || "Me";
    const consent = personConsent({ kind: "own-voice", agent: null });
    const { recording } = await recordingFromPieces({ pieces, person: name, language, consent });
    return { id: recording.id, pieces: pieces.length, seconds: recording.seconds };
}

const SAMPLE = /^sample-[0-9a-f]{8}\.(wav|aiff)$/;

/** Puts one spoken sound into the folder of the voice, in place of the last one, so the file ends with the voice. */
export function writeSample(id: string, audio: Uint8Array, extension: "wav" | "aiff" = "wav"): string {
    // The voice can be forgotten while it speaks, and then nothing of it is written again.
    const folder = voiceDir(getLearnedVoice(id).id);
    const file = join(folder, `sample-${randomBytes(4).toString("hex")}.${extension}`);
    const staged = `${file}.new`;
    writeFileSync(staged, audio, { mode: 0o600 });
    renameSync(staged, file);

    for (const old of readdirSync(folder)) {
        if (SAMPLE.test(old) && join(folder, old) !== file) {
            rmSync(join(folder, old), { force: true });
        }
    }

    return file;
}

/** Speaks one sentence into a file in the folder of the voice, so the file ends with the voice. Nothing is played. */
export async function sampleVoice({
    id,
    text,
    language,
    engineOf = speechEngineFor,
}: {
    id: string;
    text?: string;
    language?: OwnVoiceLanguage;
    engineOf?: typeof speechEngineFor;
}): Promise<{ path: string; note: string | null }> {
    const voice = getLearnedVoice(id);

    if (voice.held || voice.rented) {
        throw new Error(`${voiceLearner(voice.provider).title} takes money for each sentence of this voice.`);
    }

    const engine = engineOf(voice.provider);

    if (!engine) {
        throw new Error(`Nothing on this Mac speaks with a voice of ${voice.provider}`);
    }

    const spoken = language ?? languageOf(voice);
    const { audio, note } = await engine.synthesize(text?.trim() || SAMPLES[spoken], {
        voice: spokenName(voice),
        language: spoken,
    });
    // The voice can be forgotten while it speaks, and then nothing of it is written again.
    const file = writeSample(id, audio);

    // A person can drag it into a movie, and what a post has to say about the voice goes with its sound.
    const made = { path: file, provider: voice.provider, model: voice.model, name: spokenName(voice), scope: null };
    await rememberVoice(made).catch((error) =>
        logger.warn({ error }, "[voices] the sound of a sample could not be noted")
    );
    return { path: file, note: note ?? null };
}
