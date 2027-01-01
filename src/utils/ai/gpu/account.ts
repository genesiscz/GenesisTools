import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { withVaultPurpose } from "@genesiscz/utils/security/vault-purpose";
import { resolveCredential } from "../providers/credentials";
import { registerBuiltInPlugins } from "../providers/plugins";
import { tryProviderPlugin } from "../providers/registry";
import { GPU_COMPANIES, isGpuCompanyId } from "./companies";
import type { GpuModelId } from "./models";
import type { GpuCompany, GpuLogin } from "./types";

export interface GpuAccount {
    id: string;
    company: GpuCompany;
    login: GpuLogin;
}

/** Who rents the GPU of an account. No key is read. */
export async function gpuCompanyOf(accountId: string): Promise<GpuCompany | null> {
    const account = (await AiConfigStore.readOnly()).account(accountId);
    return account && isGpuCompanyId(account.provider) ? GPU_COMPANIES[account.provider] : null;
}

/** The account that a deployment runs in, with its key from the key store. */
export async function gpuAccount(accountId: string, model: GpuModelId): Promise<GpuAccount> {
    registerBuiltInPlugins();
    const account = (await AiConfigStore.readOnly()).account(accountId);
    const spec = account ? tryProviderPlugin(account.provider)?.credential : undefined;

    if (!account || !spec || !isGpuCompanyId(account.provider)) {
        throw new Error(
            `The AI account of the rented GPU is gone. Set it up again: ${toolCommand("ai gpu setup")} ${model}`
        );
    }

    const company = GPU_COMPANIES[account.provider];
    const { apiKey } = await withVaultPurpose(`sign a call to the rented GPU at ${company.title}`, () =>
        resolveCredential(account, spec)
    );

    if (!apiKey) {
        throw new Error(`The account "${account.name}" has no call key for ${company.title}.`);
    }

    return { id: account.id, company, login: { callKey: apiKey } };
}
