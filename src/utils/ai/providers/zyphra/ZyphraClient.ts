import { logger } from "@genesiscz/utils/logger";
import { providerApiKey } from "../resolve";

export const ZYPHRA_PROVIDER_ID = "zyphra";
/** Always named in a request: the default of the API is an older model. */
export const ZONOS3_SMALL_MODEL = "zyphra/ZONOS3-Small";
const BASE_URL = "https://api.zyphracloud.com/api/v1";

/** Transport for every call. The key comes from the caller or from the accounts, never from the environment on its own. */
export class ZyphraClient {
    private readonly explicitKey?: string;

    constructor(apiKey?: string) {
        this.explicitKey = apiKey?.trim() || undefined;
    }

    private async requireKey(): Promise<string> {
        return this.explicitKey ?? (await providerApiKey(ZYPHRA_PROVIDER_ID));
    }

    async isConfigured(): Promise<boolean> {
        try {
            await this.requireKey();
            return true;
        } catch (err) {
            logger.debug({ err }, "zyphra has no usable credential");
            return false;
        }
    }

    async fetch(path: string, init?: RequestInit): Promise<Response> {
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${await this.requireKey()}`);
        const method = init?.method ?? "GET";
        logger.debug({ provider: ZYPHRA_PROVIDER_ID, method, path }, "zyphra request");
        const response = await fetch(`${BASE_URL}${path}`, { ...init, headers });
        logger.debug({ provider: ZYPHRA_PROVIDER_ID, method, status: response.status }, "zyphra response");
        return response;
    }
}
