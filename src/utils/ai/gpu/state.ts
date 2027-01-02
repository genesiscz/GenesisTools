import { aiGpuSetupCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { logger } from "@genesiscz/utils/logger";
import { gpuCompanyOf } from "./account";
import { GPU_COMPANIES, GPU_COMPANY_IDS } from "./companies";
import { type DeploymentFile, isAwake, monthUsd, readDeployment } from "./deployments";
import { GPU_MODELS, type GpuModelId } from "./models";
import { usualStartSec, usualWakeUsd, wakeWords } from "./money";
import { sleepsByItself } from "./open";
import { assertSamePlace, billAt } from "./place";
import { oldProgramLine } from "./program";
import type { GpuCompany, GpuState } from "./types";

export interface GpuModelState {
    model: GpuModelId;
    title: string;
    /** Null: nothing is deployed anywhere, or nobody can be asked. */
    company: GpuCompany | null;
    file: DeploymentFile | null;
    state: GpuState | null;
    /** Of this month: the larger of our count and the bill. */
    usedUsd: number | null;
    wake: { sec: number; usd: number } | null;
    /** Set when the deployed program is not the one of this tool. */
    outdated: string | null;
}

export interface GpuStateDeps {
    companies?: readonly GpuCompany[];
    accountCompany?(accountId: string): Promise<GpuCompany | null>;
    now?: () => Date;
}

/** What runs where, asked from the management side of each company only: it never wakes a GPU and saves nothing. */
export async function gpuState(
    model: GpuModelId,
    {
        companies = GPU_COMPANY_IDS.map((id) => GPU_COMPANIES[id]),
        accountCompany = gpuCompanyOf,
        now = () => new Date(),
    }: GpuStateDeps = {}
): Promise<GpuModelState> {
    const file = readDeployment(model);
    const spec = GPU_MODELS[model];
    const owner = file ? await accountCompany(file.accountId) : null;
    const asked = owner ? [owner] : companies;
    let company: GpuCompany | null = owner;
    let state: GpuState | null = null;

    for (const candidate of asked) {
        if (await candidate.missingProgram()) {
            continue;
        }

        try {
            if (candidate === owner) {
                await assertSamePlace(candidate, file?.place);
            }

            const found = await candidate.find(model);

            if (found) {
                company = candidate;
                state = found.state;
                break;
            }
        } catch (error) {
            logger.warn({ error, company: candidate.id }, "[gpu] the company cannot be asked");
            state = { kind: "unknown", why: error instanceof Error ? error.message : String(error) };
        }
    }

    // Without the program of the company only our own notes say whether it runs.
    if (!state && file) {
        state = isAwake(file, now()) ? { kind: "awake" } : { kind: "asleep" };
    }

    const bill = company ? await billAt(company, model, file?.place) : null;
    const usedUsd = file ? Math.max(monthUsd(file, now()), bill ?? 0) : bill;
    const wake =
        company && file
            ? { sec: usualStartSec(file, spec), usd: usualWakeUsd(file, spec, company.usdPerSec(spec.machine)) }
            : null;

    const outdated = company ? oldProgramLine(company, file) : null;

    return { model, title: spec.title, company, file, state, usedUsd, wake, outdated };
}

/** The words of a state, for the terminal and later for a window. */
export function gpuStateWords(shown: GpuModelState): string {
    const { model, title, company, file, state, usedUsd, wake, outdated } = shown;
    const head = `${model} (${title})`;

    if (!state) {
        return `${head}: not set up. Set it up with "${aiGpuSetupCommand(model)}".`;
    }

    const where = company ? ` at ${company.title}` : "";
    const now = state.kind === "unknown" ? `the state${where} cannot be read: ${state.why}` : `${state.kind}${where}`;

    if (!file) {
        return `${head}: ${now}. It is not set up on this Mac: ${aiGpuSetupCommand(model)}`;
    }

    const parts = [`${head}: ${now}.`];

    if (state.kind === "asleep" && wake) {
        parts.push(`Wakes in ${wakeWords(wake)}.`);
    } else if (state.kind !== "unknown") {
        parts.push(sleepsByItself(file.idleSec));
    }

    if (usedUsd !== null) {
        parts.push(`$${usedUsd.toFixed(2)} of $${file.monthLimitUsd.toFixed(2)} used this month.`);
    }

    if (outdated) {
        parts.push(`${outdated} The command: ${aiGpuSetupCommand(model)}`);
    }

    return parts.join(" ");
}
