/** The table of hosts, and the host of this home. */
import { existsSync } from "node:fs";
import type { Capability, HostFacts } from "@genesiscz/utils/work/hosting/needs";
import type { WorkPorts } from "@genesiscz/utils/work/service";
import { macHost } from "./mac";
import { NO_DELIVERY, NO_LEGACY, serverHost, workServerConfigPath } from "./server";
import type { StoreHost } from "./types";

export { NO_DELIVERY, NO_LEGACY, workServerConfigPath, workServerDevicesPath } from "./server";
export type { StoreHost } from "./types";

export const HOSTS: Record<HostFacts["kind"], () => StoreHost> = {
    mac: macHost,
    server: () => serverHost(),
};

/** "server" when this home has `work/server/config.json`, else "mac": the CLI on a server loads no Mac port. */
export function hostHere(): StoreHost {
    return HOSTS[existsSync(workServerConfigPath()) ? "server" : "mac"]();
}

/** The capability each port stands for; null: every host has the port. A new port does not compile without a row. */
export const PORT_NEEDS: Record<keyof WorkPorts, Capability | null> = {
    legacy: "legacy",
    delivery: "sessions",
    lineage: "sessions",
    triggers: "triggers",
    integrations: "integrations",
    routines: "routines",
    agents: "sessions",
    reminderWriter: "machine",
    aiUsage: "machine",
    people: "people",
    connectors: null,
};

/** The stand-ins a host without the capability gives for a port that every session must carry. */
const ABSENT: ReadonlySet<unknown> = new Set<unknown>([NO_LEGACY, NO_DELIVERY]);

/** True when the port is really there: present and not a stand-in of a missing capability. */
export function portPresent(port: unknown): boolean {
    return port !== undefined && !ABSENT.has(port);
}
