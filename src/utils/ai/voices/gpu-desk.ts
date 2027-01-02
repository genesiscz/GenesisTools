import { renderToBuffer } from "@genesiscz/utils/macos/tts";
import { gpuCompanyOf } from "../gpu/account";
import { gpuLocal } from "../gpu/local";
import type { GpuModelId } from "../gpu/models";
import type { GpuDoor } from "../gpu/open";
import { personConsent } from "./consent";
import { copyToGpu, gpuCopyQuestion, planGpuCopy } from "./copy";
import { sampleVoice, writeSample } from "./desk";
import { SAMPLES } from "./reading";
import { speakRented } from "./rented";
import { sayVoiceOf } from "./say-voice";
import type { GpuCopyPlanShown, LearningNow, OwnVoiceLanguage, RentedPlay } from "./schemas";
import { getLearnedVoice } from "./store";
import { setWaking, wakingNow } from "./waking";

/** What the Voices window does with a rented GPU. Only `playRentedAtDesk` with `wake` can start one. */

const MODEL: GpuModelId = "zonos3-small";
/** A start has 900 s and a sentence has 180 s at the company; this ends what hangs beyond both. */
const PLAY_DEADLINE_MS = 20 * 60_000;

/** One for each sentence on its way, so a stop ends a pending start also after a later play. */
const playing = new Set<AbortController>();

/** "Alice (exact)" at Modal is suggested as "modal-alice". */
const suggestedName = (company: string, name: string): string =>
    `${company}-${name
        .replace(/\(.*?\)/g, "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, "-")}`;

export async function gpuCopyPlanAtDesk(
    id: string,
    { companyOf = gpuCompanyOf }: { companyOf?: typeof gpuCompanyOf } = {}
): Promise<GpuCopyPlanShown> {
    const plan = await planGpuCopy({ id, model: MODEL, companyOf });
    const company = await companyOf(plan.accountId);
    const local = gpuLocal({ model: plan.model, company });
    return {
        question: gpuCopyQuestion(plan),
        site: plan.site,
        send: plan.send,
        company: company?.title ?? plan.site,
        name: suggestedName(company?.id ?? "gpu", plan.voice.name),
        wake: local.wake,
        usedUsd: local.usedUsd,
        limitUsd: local.limitUsd,
    };
}

/** The caller has made sure that a person asks. `sendsTo` is the site that the person saw. */
export async function copyAtDesk({
    id,
    name,
    sendsTo,
    companyOf = gpuCompanyOf,
}: {
    id: string;
    name: string;
    sendsTo: string;
    companyOf?: typeof gpuCompanyOf;
}): Promise<{ id: string; name: string }> {
    const plan = await planGpuCopy({ id, model: MODEL, companyOf });

    if (plan.site !== sendsTo) {
        throw new Error("The voice would go to another place than the one you saw. Look again.");
    }

    const consent = personConsent({ kind: plan.voice.consent.kind, sendsTo: plan.site, agent: null });
    const copy = copyToGpu({ plan, name, consent });
    return { id: copy.id, name: copy.name };
}

export function stopRentedAtDesk(): void {
    for (const one of playing) {
        one.abort(new Error("You stopped it."));
    }
}

/**
 * Speaks one sentence with a copy into a file; nothing is played. Without `wake` a sleeping GPU is not asked anything and
 * the voice of this Mac that the copy came from speaks. With `wake` it is the copy or an error.
 */
export async function playRentedAtDesk({
    id,
    wake,
    text,
    language,
    signal,
    told = () => {},
    door,
    standInSample = sampleVoice,
    macSample = renderToBuffer,
}: {
    id: string;
    wake: boolean;
    text?: string;
    language?: OwnVoiceLanguage;
    signal?: AbortSignal;
    told?(now: LearningNow): void;
    door?: GpuDoor;
    standInSample?: (input: Parameters<typeof sampleVoice>[0]) => ReturnType<typeof sampleVoice>;
    macSample?: (text: string) => Promise<Buffer>;
}): Promise<RentedPlay> {
    const voice = sayVoiceOf(id);

    if (voice?.provider !== "gpu") {
        throw new Error("This voice is not a copy for a rented GPU.");
    }

    if (wake && wakingNow()) {
        throw new Error("The rented GPU starts already. Wait until it is awake.");
    }

    const learned = getLearnedVoice(voice.id);
    const spoken = language ?? (learned.language === "cs" || learned.language === "sk" ? learned.language : "en");
    const sentence = text?.trim() || SAMPLES[spoken];
    const stopping = new AbortController();
    const stop = AbortSignal.any([stopping.signal, AbortSignal.timeout(PLAY_DEADLINE_MS), ...(signal ? [signal] : [])]);
    const tell = (share: number | null, words: string) => {
        const now = { name: voice.id, share, words };
        setWaking(now);
        told(now);
    };

    try {
        playing.add(stopping);

        if (wake) {
            tell(null, "The GPU starts");
        }

        const rented = await speakRented({
            voice,
            text: sentence,
            wake,
            mayStandIn: !wake,
            language: spoken,
            app: "voices-window",
            signal: stop,
            progress: wake ? tell : undefined,
            door,
        });

        if (rented.kind === "spoken") {
            const path = writeSample(voice.id, rented.audio);
            return { path, note: rented.note ?? null, line: null };
        }

        if (rented.kind === "refused") {
            throw new Error(rented.reason);
        }

        const line = `${rented.reason.replace(/[.\s]+$/, "")}, so ${rented.standIn?.name ?? "macOS"} speaks on this Mac.`;

        if (rented.standIn) {
            const { path, note } = await standInSample({ id: rented.standIn.id, text: sentence, language: spoken });
            return { path, note, line };
        }

        return { path: writeSample(voice.id, await macSample(sentence), "aiff"), note: null, line };
    } finally {
        playing.delete(stopping);

        if (wake) {
            setWaking(null);
        }
    }
}
