import { readFileSync } from "node:fs";
import { join } from "node:path";
import { aiGpuSetupCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { logger } from "@genesiscz/utils/logger";
import { gpuCompanyOf } from "../gpu/account";
import { readDeployment } from "../gpu/deployments";
import type { GpuModelId } from "../gpu/models";
import { codeRows } from "../local/runtimes/zonos3/npy";
import { assertPersonConsent, type PersonConsent } from "./consent";
import { assertMayUseRecording, findRecordingBySha, getRecording } from "./recordings";
import { getLearnedVoice, newVoiceId, saveVoice, voiceDir } from "./store";
import type { LearnedVoice } from "./types";

const CODES = "codes.npy";
/** What the server takes as a voice. */
const FRAMES = { min: 15, max: 900 };

export interface GpuCopyPlan {
    voice: LearnedVoice;
    model: GpuModelId;
    accountId: string;
    /** Where the codes go with each sentence, such as "modal.com". */
    site: string;
    codes: Uint8Array;
}

/** Everything that refuses a copy, before a person is asked. */
export async function planGpuCopy({
    id,
    model,
    companyOf = gpuCompanyOf,
}: {
    id: string;
    model: GpuModelId;
    companyOf?: typeof gpuCompanyOf;
}): Promise<GpuCopyPlan> {
    const voice = getLearnedVoice(id);

    if (voice.provider !== "zonos3" || voice.way !== "codes") {
        throw new Error(
            `Only an exact voice of this Mac can be copied to a rented GPU, and "${voice.name}" is not one. An exact voice is learned with "--way codes".`
        );
    }

    const { recording } = voice;
    let kept: ReturnType<typeof getRecording> | undefined;

    if (recording.id) {
        try {
            kept = getRecording(recording.id);
        } catch (error) {
            // The same bytes can be in the library under another id.
            logger.debug(
                { error, recording: recording.id },
                "[voices] the recording of the voice cannot be read by its id"
            );
        }
    }

    kept ??= findRecordingBySha(recording.sha256);

    if (!kept) {
        throw new Error(
            `Nothing says where the recording of "${voice.name}" came from, so it is not copied. Learn the voice again from a recording of the library.`
        );
    }

    const deployment = readDeployment(model);
    const company = deployment ? await companyOf(deployment.accountId) : null;

    if (!deployment || !company) {
        throw new Error(`Set up the rented GPU first: "${aiGpuSetupCommand(model)}".`);
    }

    assertMayUseRecording(kept, { sendsTo: company.site });
    const codes = new Uint8Array(readFileSync(join(voiceDir(voice.id), CODES)));
    const frames = codeRows(codes).length;

    if (frames < FRAMES.min || frames > FRAMES.max) {
        throw new Error(
            `The voice "${voice.name}" has ${frames} frames of codes, and the GPU takes ${FRAMES.min} to ${FRAMES.max}.`
        );
    }

    return { voice, model, accountId: deployment.accountId, site: company.site, codes };
}

/** The question to the person. It says exactly what leaves this Mac. */
export function gpuCopyQuestion({ voice, site }: GpuCopyPlan): string {
    return (
        `The copy sends the codes of the voice "${voice.name}" to ${site} with each sentence that is spoken there. ` +
        "Codes can be turned back into sound. Make the copy?"
    );
}

/** Saves the copy on this Mac. Nothing is sent now: the codes go with each sentence. */
export function copyToGpu({
    plan,
    name,
    consent,
}: {
    plan: GpuCopyPlan;
    name: string;
    consent: PersonConsent;
}): LearnedVoice {
    assertPersonConsent(consent, plan.site);
    const { voice, model, accountId, codes } = plan;
    const copy: LearnedVoice = {
        version: 1,
        id: newVoiceId(name),
        name,
        provider: "gpu",
        model,
        way: "codes",
        language: voice.language,
        learnedAt: new Date().toISOString(),
        recording: voice.recording,
        consent: { ...consent },
        rented: { accountId, standIn: voice.id },
    };
    saveVoice(copy, [{ name: CODES, bytes: codes }]);
    return copy;
}

export function rentedCodes(id: string): number[][] {
    return codeRows(new Uint8Array(readFileSync(join(voiceDir(id), CODES))));
}
