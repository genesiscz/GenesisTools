import type { DeploymentFile } from "./deployments";
import type { GpuCompany } from "./types";

/** The GPU stays usable with it: only a new set-up deploys, and a person starts that. */
export const OLD_PROGRAM = "The program at the GPU is older than this tool. Set it up again to get its repairs.";

export function oldProgramLine(company: Pick<GpuCompany, "program">, file: DeploymentFile | null): string | null {
    if (!file) {
        return null;
    }

    const now = company.program(file.model);
    return now && file.program !== now ? OLD_PROGRAM : null;
}
