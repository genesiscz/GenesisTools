/** Azure DevOps credentials from the signed-in Azure CLI (`az login`). */

import { spawnRunner } from "@genesiscz/utils/git/origins/runner";
import type { CommandRunner } from "@genesiscz/utils/git/origins/types";
import { type AdoGetJson, AZURE_DEVOPS_RESOURCE_ID } from "./work-item";

/** The CLI answers within seconds; a minute covers a slow sign-in refresh without letting a hung CLI hold a run. */
const AZ_TIMEOUT_MS = 60_000;
const TOKEN_LIFETIME_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

export type AzTokenResult = { ok: true; token: string } | { ok: false; stderr: string };

/** One `az account get-access-token` for a resource (Azure DevOps by default): the token, or what the CLI printed. */
export async function azAccessToken(
    resource: string = AZURE_DEVOPS_RESOURCE_ID,
    run: CommandRunner = spawnRunner
): Promise<AzTokenResult> {
    const result = await run(
        ["az", "account", "get-access-token", "--resource", resource, "--query", "accessToken", "-o", "tsv"],
        {
            cwd: process.cwd(),
            timeoutMs: AZ_TIMEOUT_MS,
        }
    );
    const token = result.stdout.trim();
    return result.code === 0 && token !== "" ? { ok: true, token } : { ok: false, stderr: result.stderr.trim() };
}

/**
 * An AdoGetJson that signs each GET with an Azure CLI token, asked again after five minutes. A failed sign-in, a
 * refused request and an HTML answer (the sign-in page) each throw with what went wrong.
 */
export function azCliGetJson(
    options: {
        token?: () => Promise<AzTokenResult>;
        fetch?: (url: string, init: RequestInit) => Promise<Response>;
    } = {}
): AdoGetJson {
    const token = options.token ?? (() => azAccessToken());
    const send = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
    let cached: { token: string; until: number } | null = null;

    return async (url) => {
        if (cached === null || Date.now() >= cached.until) {
            const answer = await token();

            if (!answer.ok) {
                const first = (answer.stderr.split("\n")[0] ?? "").replace(/^ERROR:\s*/i, "");
                throw new Error(
                    `Azure CLI sign-in failed: ${first || "az account get-access-token returned no token"}`
                );
            }

            cached = { token: answer.token, until: Date.now() + TOKEN_LIFETIME_MS };
        }

        const res = await send(url, {
            headers: { Authorization: `Bearer ${cached.token}`, Accept: "application/json" },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (!res.ok) {
            throw new Error(`Azure DevOps answered ${res.status} ${res.statusText} for ${url}`);
        }

        if (!(res.headers.get("content-type") ?? "").includes("json")) {
            throw new Error(`Azure DevOps answered with a page, not JSON, for ${url}: sign in again with az login`);
        }

        return res.json();
    };
}
