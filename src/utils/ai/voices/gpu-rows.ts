import { logger } from "@genesiscz/utils/logger";
import { gpuCompanyOf } from "../gpu/account";
import { gpuLocal } from "../gpu/local";
import { GPU_MODELS, type GpuModelId } from "../gpu/models";
import type { GpuCompany } from "../gpu/types";
import type { RentedRow } from "./schemas";
import { getLearnedVoice } from "./store";
import type { LearnedVoice } from "./types";

const isGpuModel = (model: string): model is GpuModelId => Object.hasOwn(GPU_MODELS, model);

/** Only an exact voice of this Mac goes to a rented GPU. Whether its recording may go is said by `planGpuCopy`. */
export const canCopyToGpu = ({ provider, way, held, rented }: LearnedVoice): boolean =>
    provider === "zonos3" && way === "codes" && !held && !rented;

function standInName(id: string | null): string | null {
    if (!id) {
        return null;
    }

    try {
        return getLearnedVoice(id).name;
    } catch (error) {
        logger.debug({ error, voice: id }, "[voices] the voice that stands in is gone");
        return null;
    }
}

/** The state of each copy that speaks on a rented GPU, by its id. Only files of this Mac are read. */
export async function rentedRows({
    voices,
    starting,
    companyOf = gpuCompanyOf,
    now = new Date(),
}: {
    voices: readonly LearnedVoice[];
    /** The copy whose GPU starts now. */
    starting: { id: string; words: string } | null;
    companyOf?: typeof gpuCompanyOf;
    now?: Date;
}): Promise<Map<string, RentedRow>> {
    const rows = new Map<string, RentedRow>();
    const companies = new Map<string, Promise<GpuCompany | null>>();

    for (const { id, model, rented } of voices) {
        if (!rented || !isGpuModel(model)) {
            continue;
        }

        let owner = companies.get(rented.accountId);

        if (!owner) {
            owner = companyOf(rented.accountId).catch((error) => {
                logger.warn({ error }, "[voices] the account of a rented copy cannot be read");
                return null;
            });
            companies.set(rented.accountId, owner);
        }

        const company = await owner;
        const local = gpuLocal({ model, company, starting: starting?.id === id ? starting.words : null, now });
        rows.set(id, {
            company: company?.title ?? "Modal",
            state: local.state,
            words: local.words,
            wake: local.wake,
            awakeUntil: local.awakeUntil,
            standIn: standInName(rented.standIn),
        });
    }

    return rows;
}
