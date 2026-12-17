import type { DeviceStore } from "@genesiscz/utils/device-pairing/device-store";
import { inviteProvider } from "./invite";
import { passkeyProvider } from "./passkey";
import type { IdentityConfig, IdentityProvider, IdentityProviderId } from "./types";

export type { IdentityConfig, IdentityContext, IdentityProvider, IdentityProviderId, Proven } from "./types";
export { IDENTITY_PROVIDER_IDS } from "./types";

export interface IdentityDeps {
    devices: DeviceStore;
}

/** One row for each provider; the config key `identity.providers.<id>` is its argument. A new provider is a folder and a row. */
export const IDENTITY_PROVIDERS: {
    [K in IdentityProviderId]: (config: IdentityConfig[K], deps: IdentityDeps) => IdentityProvider;
} = {
    invite: inviteProvider,
    passkey: passkeyProvider,
};
