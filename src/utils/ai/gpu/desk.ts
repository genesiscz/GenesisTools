import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { logger } from "@genesiscz/utils/logger";
import { gpuCompanyOf } from "./account";
import { GPU_COMPANIES, isGpuCompanyId } from "./companies";
import { readDeployment } from "./deployments";
import { gpuLocal } from "./local";
import { GPU_MODELS, type GpuModelId } from "./models";
import { removeGpu, setGpuLimit, setupGpu } from "./setup";
import type { GpuCompany } from "./types";

/** What the card "Rented GPU" does. It runs in the service of the app, and no call of it reaches the GPU itself. */

const MODEL: GpuModelId = "zonos3-small";
/** An image of a model is built at the company the first time, which takes minutes. */
const SETUP_DEADLINE_MS = 30 * 60_000;

export interface GpuBusy {
    words: string;
    share: number | null;
}

let busy: GpuBusy | null = null;
let stopping = new AbortController();

export interface GpuCardDeps {
    company?: () => Promise<GpuCompany>;
    accounts?: () => Promise<string[]>;
}

async function companyInUse(): Promise<GpuCompany> {
    const file = readDeployment(MODEL);
    const owner = file ? await gpuCompanyOf(file.accountId).catch(() => null) : null;
    return owner ?? GPU_COMPANIES.modal;
}

async function gpuAccounts(): Promise<string[]> {
    return (await AiConfigStore.readOnly())
        .accounts()
        .filter((account) => isGpuCompanyId(account.provider))
        .map((account) => account.name);
}

export async function gpuCard({ company: companyOf = companyInUse, accounts = gpuAccounts }: GpuCardDeps = {}) {
    const company = await companyOf();
    const [missing, names] = await Promise.all([company.missingProgram(), accounts()]);
    const local = gpuLocal({ model: MODEL, company, starting: null });
    let help: string | null = null;

    if (missing) {
        help = `${company.title} needs the program ${missing.name}. Install it with: ${missing.install}`;
    } else if (local.state === "not-set-up") {
        help =
            names.length === 0
                ? `No ${company.title} account yet. Set-up makes one with the name you give. Sign in once with "${company.id} setup" first.`
                : `Set-up builds the model at ${company.title}. It does not wake the GPU.`;
    }

    return {
        model: MODEL,
        title: GPU_MODELS[MODEL].title,
        company: company.title,
        site: company.site,
        budget: company.budget.words,
        state: local.state,
        words: local.words,
        usedUsd: local.usedUsd,
        limitUsd: local.limitUsd,
        accounts: names,
        missing,
        help,
        busy,
    };
}

/** The caller has made sure that a person asks. */
export async function setUpGpuAtDesk({
    account,
    monthLimitUsd,
    signal,
    told = () => {},
    setup = setupGpu,
}: {
    account: string;
    monthLimitUsd: number;
    signal?: AbortSignal;
    told?(now: GpuBusy): void;
    setup?: typeof setupGpu;
}): Promise<void> {
    if (busy) {
        throw new Error("The rented GPU is being set up already. Wait until it ends.");
    }

    stopping = new AbortController();
    const stop = AbortSignal.any([
        stopping.signal,
        AbortSignal.timeout(SETUP_DEADLINE_MS),
        ...(signal ? [signal] : []),
    ]);
    const tell = (share: number | null, words: string) => {
        busy = { share, words };
        told(busy);
    };
    tell(null, "Setting up");

    try {
        await setup({ model: MODEL, account, monthLimitUsd, signal: stop, progress: tell });
    } catch (error) {
        logger.warn({ error }, "[gpu] the set-up from the window failed");
        stop.throwIfAborted();
        throw error;
    } finally {
        busy = null;
    }
}

export function stopGpuSetUp(): void {
    stopping.abort(new Error("You stopped it. The rented GPU is not set up."));
}

export async function setLimitAtDesk(usd: number): Promise<void> {
    await setGpuLimit(MODEL, usd);
}

export async function removeGpuAtDesk(remove: typeof removeGpu = removeGpu): Promise<void> {
    await remove(MODEL);
}
