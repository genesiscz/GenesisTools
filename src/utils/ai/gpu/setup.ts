import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { addAccount, editAccount } from "@genesiscz/utils/ai/config/account-ops";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { logger } from "@genesiscz/utils/logger";
import { gpuAccount } from "./account";
import { GPU_COMPANIES, isGpuCompanyId } from "./companies";
import { forgetDeployment, monthId, readDeployment, saveDeployment, updateDeployment } from "./deployments";
import { GPU_MODELS, type GpuModelId } from "./models";
import { assertSamePlace, billAt } from "./place";
import type { GpuCompany } from "./types";

export const DEFAULT_IDLE_SEC = 60;

async function accountNamed(name: string): Promise<AccountEntry> {
    const found = (await AiConfigStore.readOnly()).account(name);

    if (!found) {
        return addAccount({ provider: "modal", name });
    }

    if (!isGpuCompanyId(found.provider)) {
        throw new Error(`The account "${found.name}" is ${found.provider}. A rented GPU needs a Modal account.`);
    }

    return found;
}

function companyOf(account: AccountEntry): GpuCompany {
    if (!isGpuCompanyId(account.provider)) {
        throw new Error(`${account.provider} rents no GPU`);
    }

    return GPU_COMPANIES[account.provider];
}

/** Puts the model on a GPU of the company of the account and writes the deployment file. Nothing wakes the GPU. */
export async function setupGpu({
    model,
    account: name,
    monthLimitUsd,
    idleSec,
    signal,
    progress,
}: {
    model: GpuModelId;
    account: string;
    /** Absent: a second set-up keeps the limit of the first, also one that is changed while it runs. */
    monthLimitUsd?: number;
    /** Absent: what the set-up before had, else the default. */
    idleSec?: number;
    signal?: AbortSignal;
    progress?(share: number | null, words: string): void;
}): Promise<{ url: string; company: GpuCompany; idleSec: number }> {
    const account = await accountNamed(name);
    const company = companyOf(account);
    const missing = await company.missingProgram();

    if (missing) {
        throw new Error(`${company.title} needs the program ${missing.name}. Install it with: ${missing.install}`);
    }

    const previous = readDeployment(model);

    if (monthLimitUsd === undefined && !previous) {
        throw new Error("The rented GPU is not set up on this Mac, so it has no limit to keep.");
    }

    const idle = idleSec ?? previous?.idleSec ?? DEFAULT_IDLE_SEC;
    // A set-up somewhere else would leave the app and the weights of the first one behind, with nothing naming them.
    await assertSamePlace(company, previous?.place);
    const place = await company.place();
    let login: { callKey: string } | undefined;

    try {
        login = (await gpuAccount(account.id, model)).login;
    } catch (error) {
        logger.debug({ error }, "[gpu] the account has no call key yet");
    }

    // Read before the deploy, so a file that changes while it runs never counts as deployed.
    const program = company.program(model) ?? undefined;
    const made = await company.deploy({ model: GPU_MODELS[model], idleSec: idle, login, signal, progress });

    if (!login) {
        await editAccount(account.id, { apiKey: made.login.callKey });
    }

    const before = readDeployment(model);
    const now = new Date();
    const bill = await billAt(company, model, place);
    const own = before?.month.id === monthId(now) ? before.month.usd : 0;
    saveDeployment({
        version: 1,
        model,
        accountId: account.id,
        url: made.url,
        place,
        program,
        idleSec: idle,
        // The first set-up refused above when no limit was given.
        monthLimitUsd: monthLimitUsd ?? (before ?? previous)?.monthLimitUsd ?? 0,
        startsSec: before?.startsSec ?? [],
        awake: null,
        month: { id: monthId(now), usd: Math.max(own, bill ?? 0) },
    });

    return { url: made.url, company, idleSec: idle };
}

export async function setGpuLimit(model: GpuModelId, monthLimitUsd: number): Promise<void> {
    const saved = await updateDeployment(model, (file) => ({ ...file, monthLimitUsd }));

    if (!saved) {
        throw new Error("The rented GPU is not set up on this Mac, so it has no limit.");
    }
}

/** Ends everything at the company with the name of this model. The account and its key stay. */
export async function removeGpu(model: GpuModelId): Promise<GpuCompany> {
    const file = readDeployment(model);
    const store = await AiConfigStore.readOnly();
    const account = file ? store.account(file.accountId) : undefined;
    const company = account ? companyOf(account) : GPU_COMPANIES.modal;
    await assertSamePlace(company, file?.place);
    await company.remove(model);
    forgetDeployment(model);
    return company;
}
