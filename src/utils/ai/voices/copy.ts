import { readFileSync } from "node:fs";
import { join } from "node:path";
import { aiGpuSetupCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { gpuCompanyOf } from "../gpu/account";
import { readDeployment } from "../gpu/deployments";
import type { GpuModelId } from "../gpu/models";
import { codeRows } from "../local/runtimes/zonos3/npy";
import { assertPersonConsent, type PersonConsent } from "./consent";
import {
    accountNameOf,
    maySend,
    needsSendYes,
    refOf,
    SendNotAllowed,
    type SendQuestion,
    sendQuestion,
    subjectOfVoice,
} from "./sends";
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
    /** What has to be asked before its codes may go. Null: nothing beyond the copy itself. */
    send: SendQuestion | null;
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

    const deployment = readDeployment(model);
    const company = deployment ? await companyOf(deployment.accountId) : null;

    if (!deployment || !company) {
        throw new Error(`Set up the rented GPU first: "${aiGpuSetupCommand(model)}".`);
    }

    const codes = new Uint8Array(readFileSync(join(voiceDir(voice.id), CODES)));
    const frames = codeRows(codes).length;

    if (frames < FRAMES.min || frames > FRAMES.max) {
        throw new Error(
            `The voice "${voice.name}" has ${frames} frames of codes, and the GPU takes ${FRAMES.min} to ${FRAMES.max}.`
        );
    }

    const { accountId } = deployment;
    const subject = subjectOfVoice(voice);
    const to = { site: company.site, accountId, accountName: await accountNameOf(accountId) };
    const send = maySend(subject, to) ? null : sendQuestion({ subject, thing: "codes", to });
    return { voice, model, accountId, site: company.site, codes, send };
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
    const { voice, model, accountId, site, codes } = plan;
    // Read again: the yes can have been taken back since the plan was made.
    const subject = subjectOfVoice(getLearnedVoice(voice.id));

    if (!maySend(subject, { site, accountId })) {
        const to = { site, accountId, accountName: accountId };
        throw new SendNotAllowed(plan.send ?? sendQuestion({ subject, thing: "codes", to }));
    }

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
        rented: { accountId, standIn: voice.id, ...(needsSendYes(subject) ? { gate: refOf(subject) } : {}) },
    };
    saveVoice(copy, [{ name: CODES, bytes: codes }]);
    return copy;
}

export function rentedCodes(id: string): number[][] {
    return codeRows(new Uint8Array(readFileSync(join(voiceDir(id), CODES))));
}
