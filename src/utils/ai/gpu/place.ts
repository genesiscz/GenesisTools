import { logger } from "@genesiscz/utils/logger";
import type { GpuModelId } from "./models";
import type { GpuCompany } from "./types";

/** Throws when this Mac no longer points where the GPU was set up, so nothing is read or removed somewhere else. */
export async function assertSamePlace(company: GpuCompany, place: string | undefined): Promise<void> {
    if (!place) {
        return;
    }

    const now = await company.place();

    if (now !== place) {
        throw new Error(
            `The rented GPU was set up in "${place}" at ${company.title}, and this Mac points at "${now}" now. Switch back to "${place}" first.`
        );
    }
}

/** The bill of the place of the set-up. Null when it cannot be read, also because this Mac points elsewhere. */
export async function billAt(
    company: GpuCompany,
    model: GpuModelId,
    place: string | undefined
): Promise<number | null> {
    try {
        await assertSamePlace(company, place);
    } catch (error) {
        logger.warn({ error }, "[gpu] the bill is not read");
        return null;
    }

    return company.billUsd(model);
}
