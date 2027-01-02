import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { assertPersonConsent, type PersonConsent } from "./consent";
import { voiceLearner } from "./learners";
import { prepareRecording } from "./recording";
import { getLearnedVoice, markEnded, newVoiceId, saveVoice, voiceDir } from "./store";
import { trashVoiceFiles } from "./trash";
import type { LearnedVoice, LearnedVoiceProvider, VoiceLearner } from "./types";

/** The one door to a new voice: consent of a person, the recording, the driver, the folder. */
export async function learnVoice({
    provider,
    recording,
    language,
    name,
    way,
    consent,
    signal,
    progress,
    learner = voiceLearner(provider),
}: {
    provider: LearnedVoiceProvider;
    recording: string;
    language: string;
    name: string;
    way?: string;
    consent: PersonConsent;
    signal?: AbortSignal;
    progress?(share: number | null, words: string): void;
    learner?: VoiceLearner;
}): Promise<LearnedVoice> {
    assertPersonConsent(consent, learner.sendsTo);
    const needs = await learner.needs(way);

    if (!needs.ready) {
        throw new Error(needs.why ?? `${learner.title} is not ready to learn a voice`);
    }

    const work = mkdtempSync(join(tmpdir(), "gt-voice-"));

    try {
        progress?.(null, "Reading the recording");
        const prepared = await prepareRecording({ path: recording, into: work, limits: learner.limits, signal });
        const parts = await learner.learn({ recording: prepared.path, name, language, way, signal, progress });
        const voice: LearnedVoice = {
            version: 1,
            id: newVoiceId(name),
            name,
            provider,
            model: parts.model,
            way: parts.way,
            language,
            learnedAt: new Date().toISOString(),
            recording: { sha256: prepared.sha256, seconds: prepared.originalSeconds },
            consent: { ...consent },
            ...(parts.held ? { held: parts.held } : {}),
        };

        try {
            signal?.throwIfAborted();
            saveVoice(voice, parts.files);
        } catch (error) {
            // No record here means that nobody could ever delete it at the service.
            await endAtService(voice, learner);
            throw error;
        }

        return voice;
    } finally {
        // It holds the speech of a person, and the recording is not kept.
        rmSync(work, { recursive: true, force: true });
    }
}

async function endAtService(voice: LearnedVoice, learner: VoiceLearner): Promise<void> {
    if (!voice.held) {
        return;
    }

    try {
        await learner.forget?.(voice);
    } catch (error) {
        logger.warn({ error, provider: voice.provider }, "[voices] a voice without a record stays at its service");
        throw new Error(
            `The voice was made at ${learner.title} but not saved here, and it could not be deleted there. Delete "${voice.name}" on its site.`,
            { cause: error }
        );
    }
}

/** Ends everything of a voice, at the service first: a failure there leaves the folder, so it can be tried again. */
export async function forgetVoice(id: string, learner?: VoiceLearner): Promise<void> {
    const voice = getLearnedVoice(id);
    await (learner ?? voiceLearner(voice.provider)).forget?.(voice);
    markEnded(voice);
    trashVoiceFiles([voiceDir(id)], "ai-learned-voice");
}
