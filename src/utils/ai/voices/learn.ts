import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPersonConsent, type PersonConsent } from "./consent";
import { voiceLearner } from "./learners";
import { prepareRecording } from "./recording";
import { getLearnedVoice, newVoiceId, saveVoice, voiceDir } from "./store";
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
    assertPersonConsent(consent);
    const needs = await learner.needs(way);

    if (!needs.ready) {
        throw new Error(needs.why ?? `${learner.title} is not ready to learn a voice`);
    }

    const work = mkdtempSync(join(tmpdir(), "gt-voice-"));

    try {
        progress?.(null, "Reading the recording");
        const prepared = await prepareRecording({ path: recording, into: work, signal });
        const parts = await learner.learn({ recording: prepared.path, language, way, signal, progress });
        signal?.throwIfAborted();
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
            consent: { by: consent.by, kind: consent.kind, at: consent.at },
        };
        saveVoice(voice, parts.files);
        return voice;
    } finally {
        // It holds the speech of a person, and the recording is not kept.
        rmSync(work, { recursive: true, force: true });
    }
}

/** Ends everything of a voice, at the service first: a failure there leaves the folder, so it can be tried again. */
export async function forgetVoice(id: string, learner?: VoiceLearner): Promise<void> {
    const voice = getLearnedVoice(id);
    await (learner ?? voiceLearner(voice.provider)).forget?.(voice);
    trashVoiceFiles([voiceDir(id)], "ai-learned-voice");
}
