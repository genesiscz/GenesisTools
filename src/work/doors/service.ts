/**
 * The ONE adapter a TypeScript surface calls (work-items P7 decision 3): it opens a session of this process on the host
 * of this home, calls the library, runs the host's work after a write, and closes. It never spawns a CLI. The actions
 * registry's `work` area reaches it through the registered door (`registerWorkDoor`).
 */
import { errorDiagnostic, failReply, type Reply } from "@genesiscz/utils/output/reply";
import { type WorkMethodName, workMethods } from "@genesiscz/utils/work/api";
import {
    type Caller,
    registerWorkDoor,
    type SecretSlot,
    type WorkDoor,
    type WorkDoorCall,
} from "@genesiscz/utils/work/door";
import { callWork } from "@genesiscz/utils/work/handlers";
import { needsRefusal, SLOT_NEEDS } from "@genesiscz/utils/work/hosting/needs";
import type { ItemState } from "@genesiscz/utils/work/model/vocab";
import { journalHead } from "@genesiscz/utils/work/store/rows";
import { assumeStates } from "@genesiscz/utils/work/store/view";
import { hideProjects } from "@genesiscz/utils/work/tree";
import { actorOf } from "../adapters/actor";
import { hostHere, type StoreHost } from "../hosts";
import { openSession } from "../session";
import { depositHere } from "./deposit";

const CONNECTOR_METHODS = new Set<string>(["pair", "unpair", "pull", "sync"]);

/** A person caller needs a host with people; the owner's Mac never writes as someone else. */
function noPeople(verb: string, caller: Caller, host: StoreHost): Reply<never> | null {
    if (caller.kind !== "person" || host.facts.has.has("people")) {
        return null;
    }

    return failReply(verb, [
        errorDiagnostic("NO_CAPABILITY", "This door has no people; a person calls a store through its server."),
    ]);
}

/**
 * One call in this process. `quiet` is the CLI's choice: it prints the rule problems of the session; others do not.
 * `host`: the host of this home when absent; a test passes its own. `hidden`: projects the tree reads of this call
 * leave out. `assumed`: the state another store holds for an item, which the reads of this call take instead.
 */
export async function callWorkHere(
    method: WorkMethodName,
    params: unknown,
    options: WorkDoorCall & {
        quiet?: boolean;
        host?: StoreHost;
        hidden?: readonly string[];
        assumed?: ReadonlyMap<string, ItemState>;
    } = {}
): Promise<Reply<unknown>> {
    const read = workMethods[method].effect === "read";
    const caller = options.caller ?? { kind: "here" };
    const host = options.host ?? hostHere();
    const refused = noPeople(method, caller, host);

    if (refused !== null) {
        return refused;
    }

    const opened = await openSession(
        {
            ...(options.request !== undefined ? { request: options.request } : {}),
            ...(options.dryRun === true ? { dryRun: true } : {}),
            ...(options.ownerSaid !== undefined ? { ownerSaid: options.ownerSaid } : {}),
            ...(options.override !== undefined ? { override: options.override } : {}),
        },
        // A read records no actor, so it skips the transcript read of the model facet (about 400 ms).
        { actor: actorOf(caller, { model: !read }), quiet: options.quiet ?? true, host }
    );

    try {
        hideProjects(opened.session.ctx.db, options.hidden ?? []);
        assumeStates(opened.session.ctx.db, options.assumed ?? new Map());
        const syncSince =
            !read && !options.dryRun && !CONNECTOR_METHODS.has(method) ? journalHead(opened.session.ctx.db) : undefined;
        const reply = await callWork(method, params, opened.session);

        if (reply.ok && !read && options.dryRun !== true) {
            await opened.afterWrite(syncSince);
        }

        return reply;
    } finally {
        opened.close();
    }
}

/**
 * One secret into the vault of this host. The slot's row of `SLOT_NEEDS` gates it as a method row gates a call: the
 * host needs a vault, and a person caller needs the access and must not be an agent of the person.
 */
export async function depositWorkHere(
    slot: SecretSlot,
    secret: string,
    options: Pick<WorkDoorCall, "caller" | "store"> & { host?: StoreHost } = {}
): Promise<Reply<{ slot: SecretSlot["kind"]; saved: boolean }>> {
    const caller = options.caller ?? { kind: "here" };
    const host = options.host ?? hostHere();
    const noDoor = noPeople("deposit", caller, host);

    if (noDoor !== null) {
        return noDoor;
    }

    const who =
        caller.kind === "person" ? { access: caller.admitted.access, human: caller.claims.kind === "owner" } : null;
    const refused = needsRefusal({ verb: "deposit", needs: SLOT_NEEDS[slot.kind], host: host.facts, who });

    if (refused !== null) {
        return failReply("deposit", [refused]);
    }

    return depositHere(slot, secret);
}

export const workServiceDoor: WorkDoor = {
    call: (method, params, options) => callWorkHere(method, params, options),
    deposit: (slot, secret, options) => depositWorkHere(slot, secret, options),
};

/** Registers the door in this process; the genesis-tools tool calls it when it starts an action or the service. */
export function registerWorkServiceDoor(): void {
    registerWorkDoor(workServiceDoor);
}
