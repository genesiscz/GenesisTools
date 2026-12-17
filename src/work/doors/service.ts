/**
 * The ONE adapter a TypeScript surface calls (work-items P7 decision 3): it opens a session of this process, calls the
 * library, runs the notifier after a write, and closes. It never spawns a CLI. The actions registry's `work` area
 * reaches it through the registered door (`registerWorkDoor`).
 */
import { errorDiagnostic, failReply, type Reply } from "@genesiscz/utils/output/reply";
import { type WorkMethodName, workMethods } from "@genesiscz/utils/work/api";
import { registerWorkDoor, type WorkDoor, type WorkDoorCall } from "@genesiscz/utils/work/door";
import { callWork } from "@genesiscz/utils/work/handlers";
import { journalHead } from "@genesiscz/utils/work/store/rows";
import { actorHere, ownerAtSurface } from "../adapters/actor";
import { openSession } from "../session";

const CONNECTOR_METHODS = new Set<string>(["pair", "unpair", "pull", "sync"]);

/** One call in this process. `quiet` is the CLI's choice: it prints the rule problems of the session; others do not. */
export async function callWorkHere(
    method: WorkMethodName,
    params: unknown,
    options: WorkDoorCall & { quiet?: boolean } = {}
): Promise<Reply<unknown>> {
    const read = workMethods[method].effect === "read";
    const caller = options.caller ?? { kind: "here" };

    // A person caller needs a host with people (P7); this door is the owner's Mac and never writes as someone else.
    if (caller.kind === "person") {
        return failReply(method, [
            errorDiagnostic("NO_CAPABILITY", "This door has no people; a person calls a store through its server."),
        ]);
    }

    const opened = await openSession(
        {
            ...(options.request !== undefined ? { request: options.request } : {}),
            ...(options.dryRun === true ? { dryRun: true } : {}),
            ...(options.ownerSaid !== undefined ? { ownerSaid: options.ownerSaid } : {}),
            ...(options.override !== undefined ? { override: options.override } : {}),
        },
        // A read records no actor, so it skips the transcript read of the model facet (about 400 ms).
        {
            actor:
                caller.kind === "surface"
                    ? ownerAtSurface(caller.project, caller.surface)
                    : actorHere({ model: !read }),
            quiet: options.quiet ?? true,
        }
    );

    try {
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

export const workServiceDoor: WorkDoor = {
    call: (method, params, options) => callWorkHere(method, params, options),
};

/** Registers the door in this process; the genesis-tools tool calls it when it starts an action or the service. */
export function registerWorkServiceDoor(): void {
    registerWorkDoor(workServiceDoor);
}
