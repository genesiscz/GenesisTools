/**
 * What the machine that runs a store has: its capabilities, its ports and its rules. A door builds every session of a
 * call through one host; a new kind of host is one file beside `mac.ts` and `server.ts` and one row in `HOSTS`.
 */
import type { Database } from "bun:sqlite";
import type { ContextReport } from "@genesiscz/utils/work/context";
import type { HostFacts } from "@genesiscz/utils/work/hosting/needs";
import type { Actor } from "@genesiscz/utils/work/model/item";
import type { LoadProjectRules } from "@genesiscz/utils/work/rules/load";
import type { WorkPorts } from "@genesiscz/utils/work/service";

export interface StoreHost {
    readonly facts: HostFacts;
    /** The ports of one session; a port is present exactly when the host has its capability (`PORT_NEEDS`). */
    ports(db: Database, loadRules: LoadProjectRules): WorkPorts;
    /** The rule loader of one session. A server reads the built-in rules and its own machine file, never a repository. */
    ruleLoader(at: { project: string; repoRoot: string | null }): LoadProjectRules;
    /** The preflight context of the caller. A server answers an empty report. */
    context(input: { actor: Actor; db: Database; network: boolean }): Promise<ContextReport>;
    /** What runs after a successful write: the notifier and the sync the write needs. */
    afterWrite(ask: { db: Database; loadRules: LoadProjectRules; syncSince?: number }): Promise<void>;
}
