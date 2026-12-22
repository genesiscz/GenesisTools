/**
 * A server that runs a store for people: it has people and a vault, and connectors without Reminders. It has no old
 * handoff log, no agent sessions to deliver to or to trace a lineage through, no triggers, no notifier, and it reads
 * no repository of a caller.
 */
import { existsSync, readFileSync } from "node:fs";
import { DeviceStore } from "@genesiscz/utils/device-pairing/device-store";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { envKeyProvider, fileKeyProvider } from "@genesiscz/utils/security/keyring/headless";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { CANNOT, type Capability, type HostFacts } from "@genesiscz/utils/work/hosting/needs";
import type { LegacyHandoffs, SessionDelivery } from "@genesiscz/utils/work/ports";
import { projectRuleLoader } from "@genesiscz/utils/work/rules/load";
import { peoplePort } from "../adapters/people";
import { connectorPort } from "../connectors";
import { scheduleSyncAfter } from "./mac";
import type { StoreHost } from "./types";

const log = logger.child({ component: "work:host" });

/** `work/server/config.json` (`WorkServerConfig`): a home that has it is a server host for every door. */
export function workServerConfigPath(): string {
    return genesisToolsDir("work", "server", "config.json");
}

/** `work/server/devices.json`: the devices of the people of this store. */
export function workServerDevicesPath(): string {
    return genesisToolsDir("work", "server", "devices.json");
}

/** The prefix of a device token of a work server, so a leaked token names what it opens. */
export const WORK_DEVICE_TOKEN_PREFIX = "gtwork_";

/**
 * The device store of a work server. A wrong invite code never drops the pending codes of other people: the people
 * entry bounds code tries itself (`people-entry.ts`), for a request with a known address and for one without.
 */
export function workServerDeviceStore(file: string = workServerDevicesPath()): DeviceStore {
    return new DeviceStore({ file, tokenPrefix: WORK_DEVICE_TOKEN_PREFIX, invalidateCodesAfterFailures: false });
}

const SERVER_HAS: readonly Capability[] = ["people", "vault"];

/**
 * The old handoff log of a host without one: every write and check answers that it is not there. The server host's
 * ports carry no `legacy` at all, so its handoffs live in the store; this stand-in is for a door that must carry one.
 */
export const NO_LEGACY: LegacyHandoffs = {
    write: async () => ({ ok: false, error: CANNOT.legacy }),
    check: async (actions) => actions.map(() => ({ ok: false, error: CANNOT.legacy })),
};

/** The session delivery of a host that cannot reach a session: no place, and nobody alive to tell. */
export const NO_DELIVERY: SessionDelivery = {
    place: async () => null,
    deliver: async () => ({ outcome: "nobody-alive", to: null, route: "none", at: new Date().toISOString() }),
};

/**
 * The vault key of a server comes from the environment variable or the opt-in key file; a server has no keychain and
 * no window to approve one. Reading either never prompts.
 */
export function vaultKeyHere(): boolean {
    try {
        return envKeyProvider.getSync?.() !== undefined || fileKeyProvider.getSync?.() !== undefined;
    } catch (error) {
        log.warn({ err: error }, "work host: the vault key does not read; the host has no vault");
        return false;
    }
}

/** The public address in the server config, when the file names one; a broken file names none. */
function publicUrlOf(path: string): string | undefined {
    if (!existsSync(path)) {
        return undefined;
    }

    try {
        const parsed: unknown = SafeJSON.parse(readFileSync(path, "utf8"));

        if (parsed === null || typeof parsed !== "object" || !("publicUrl" in parsed)) {
            return undefined;
        }

        return typeof parsed.publicUrl === "string" && parsed.publicUrl !== "" ? parsed.publicUrl : undefined;
    } catch (error) {
        log.warn({ err: error, path }, "work host: the server config does not parse; the host names no address");
        return undefined;
    }
}

export function serverHost(
    deps: { devices?: Pick<DeviceStore, "revokeSubject">; url?: string; vault?: boolean } = {}
): StoreHost {
    const url = deps.url ?? publicUrlOf(workServerConfigPath());
    const devices = deps.devices ?? workServerDeviceStore();
    // Without a vault key (no environment variable, no opt-in key file) the host lacks the capability, so `about`
    // and the gate say so and the API way of a connector is not offered. A caller that knows the answer passes it.
    const vault = deps.vault ?? vaultKeyHere();
    const has = new Set(SERVER_HAS.filter((capability) => vault || capability !== "vault"));
    const facts: HostFacts = { kind: "server", has, ...(url !== undefined ? { url } : {}) };

    return {
        facts,
        ports: (db, loadRules) => ({
            delivery: NO_DELIVERY,
            connectors: connectorPort(db, loadRules, { has: facts.has }),
            people: peoplePort(db, { devices }),
        }),
        ruleLoader: ({ project }) => {
            // A repository path in a call or on an item names a folder of a caller's machine, never one of this host.
            const load = projectRuleLoader({ project, repoRoot: null });
            return (location) => load({ project: location.project, repoRoot: null });
        },
        context: async () => ({ current: {}, candidates: [] }),
        afterWrite: (ask) => scheduleSyncAfter(ask),
    };
}
