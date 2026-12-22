import { DEFAULT_PLACEMENT_PREFERENCES, PLACEMENT_WHERE, type PlacementPreferences } from "@ext/placement";
import type { ExtensionConfig } from "@ext/shared/types";
import { WEB_SERVICES } from "@genesiscz/utils/ui/dashboards";

export const DEFAULT_API_BASE_URL = `http://localhost:${WEB_SERVICES["youtube-server"].port}`;

const DEFAULT_CONFIG: ExtensionConfig = { apiBaseUrl: DEFAULT_API_BASE_URL };

/**
 * The server's first default (9876) is Blender MCP's port, so the server moved. A saved URL that is
 * exactly that old default was never a choice, so it reads as the new default; any other URL stays.
 */
const LEGACY_DEFAULT = /^http:\/\/(localhost|127\.0\.0\.1):9876\/?$/;

function storedBaseUrl(value: unknown): string {
    return typeof value === "string" && !LEGACY_DEFAULT.test(value) ? value : DEFAULT_CONFIG.apiBaseUrl;
}

export async function getExtensionConfig(): Promise<ExtensionConfig> {
    const stored = await chrome.storage.local.get(["apiBaseUrl", "serviceKey", "userToken"]);
    return {
        apiBaseUrl: storedBaseUrl(stored.apiBaseUrl),
        serviceKey:
            typeof stored.serviceKey === "string" && stored.serviceKey.length > 0 ? stored.serviceKey : undefined,
        userToken: typeof stored.userToken === "string" && stored.userToken.length > 0 ? stored.userToken : undefined,
    };
}

export async function setExtensionConfig(patch: Partial<ExtensionConfig>): Promise<ExtensionConfig> {
    // Write only the keys present in `patch` so concurrent writers (e.g. a
    // `config:set` racing a logout) can't read-merge-clobber each other's
    // unrelated fields. chrome.storage.local.set is a partial merge.
    if (patch.apiBaseUrl !== undefined) {
        await chrome.storage.local.set({ apiBaseUrl: patch.apiBaseUrl });
    }

    if ("serviceKey" in patch) {
        if (patch.serviceKey) {
            await chrome.storage.local.set({ serviceKey: patch.serviceKey });
        } else {
            await chrome.storage.local.remove("serviceKey");
        }
    }

    if ("userToken" in patch) {
        if (patch.userToken) {
            await chrome.storage.local.set({ userToken: patch.userToken });
        } else {
            await chrome.storage.local.remove("userToken");
        }
    }

    return getExtensionConfig();
}

export const PLACEMENT_STORAGE_KEY = "panelPlacement";
export const COLLAPSED_STORAGE_KEY = "panelCollapsed";

/** Where the panel shows is a setting of this browser, so it works without the server or an account. */
export function parsePlacementPreferences(value: unknown): PlacementPreferences {
    const raw = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

    return {
        where: PLACEMENT_WHERE.find((where) => where === raw.where) ?? DEFAULT_PLACEMENT_PREFERENCES.where,
        showInFullscreen: raw.showInFullscreen === true,
    };
}

export async function getPlacementPreferences(): Promise<PlacementPreferences> {
    const stored = await chrome.storage.local.get(PLACEMENT_STORAGE_KEY);
    return parsePlacementPreferences(stored[PLACEMENT_STORAGE_KEY]);
}

/** Changes the named fields only, on top of what is stored now: another tab may have changed the others. */
export async function patchPlacementPreferences(patch: Partial<PlacementPreferences>): Promise<void> {
    const preferences = { ...(await getPlacementPreferences()), ...patch };
    await chrome.storage.local.set({ [PLACEMENT_STORAGE_KEY]: preferences });
}

export async function getPanelCollapsed(): Promise<boolean | null> {
    const stored = await chrome.storage.local.get(COLLAPSED_STORAGE_KEY);
    const value = stored[COLLAPSED_STORAGE_KEY];
    return typeof value === "boolean" ? value : null;
}

export async function setPanelCollapsed(collapsed: boolean): Promise<void> {
    await chrome.storage.local.set({ [COLLAPSED_STORAGE_KEY]: collapsed });
}
