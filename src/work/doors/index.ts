/**
 * The ONE call of every surface of this machine: the CLI, the MCP tools, the REPL, the actions service and the trigger
 * daemon. It asks `stores.json` which store the call goes to, then calls this machine's door or the server's. With no
 * file, every call is local and reads nothing else.
 */

import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { errorDiagnostic, failReply, type Reply } from "@genesiscz/utils/output/reply";
import type { WorkMethodName } from "@genesiscz/utils/work/api";
import type { Caller, SecretSlot, WorkDoor, WorkDoorCall } from "@genesiscz/utils/work/door";
import { actorHere } from "../adapters/actor";
import { LOCAL_STORE, loadStores, storesPath } from "../lib/stores";
import { remoteDoor } from "./remote";
import { routeOf, type StoreRoute } from "./route";
import { callWorkHere, depositWorkHere } from "./service";

/**
 * The route of one ask on this machine. `project` is asked only when a binding could matter. A file that does not read
 * refuses every call but an explicit `local`: a bound project could be in it.
 */
export function routeHere(ask: { store?: string; project?: string; caller?: Caller }): StoreRoute {
    // An entry's person is in this store already; only the calls of this machine travel.
    if (ask.store === LOCAL_STORE || ask.caller?.kind === "person") {
        return { kind: "local" };
    }

    const loaded = loadStores();

    if (loaded.kind === "broken") {
        return {
            kind: "broken",
            name: ask.store ?? "?",
            reason: `${storesPath()} does not read: ${loaded.reason}`,
        };
    }

    if (ask.store === undefined && Object.keys(loaded.file.projects).length === 0) {
        return { kind: "local" };
    }

    const project =
        ask.project ?? (ask.caller?.kind === "surface" ? ask.caller.project : actorHere({ model: false }).project);
    return routeOf({ ...(ask.store !== undefined ? { store: ask.store } : {}), project }, loaded.file);
}

function refused(
    verb: string,
    store: string | undefined,
    route: Extract<StoreRoute, { kind: "broken" }>
): Reply<never> {
    const code =
        loadStores().kind === "broken" ? "STORES_BROKEN" : store !== undefined ? "STORE_UNKNOWN" : "STORE_UNBOUND";
    return failReply(verb, [
        errorDiagnostic(
            code,
            `${route.reason} Nothing was read or written. See ${toolCommand("work store list")}; --store ${LOCAL_STORE} names this machine's store.`
        ),
    ]);
}

/** The project a method's params name, which wins over the folder the caller is in. */
function namedProject(params: unknown): string | undefined {
    if (params === null || typeof params !== "object" || !("project" in params)) {
        return undefined;
    }

    return typeof params.project === "string" && params.project !== "" ? params.project : undefined;
}

export async function callWorkDoor(
    method: WorkMethodName,
    params: unknown,
    options: WorkDoorCall & { quiet?: boolean } = {}
): Promise<Reply<unknown>> {
    const { store, ...rest } = options;
    const project = namedProject(params);
    const route = routeHere({
        ...(store !== undefined ? { store } : {}),
        ...(project !== undefined ? { project } : {}),
        ...(options.caller !== undefined ? { caller: options.caller } : {}),
    });

    if (route.kind === "broken") {
        return refused(method, store, route);
    }

    if (route.kind === "server") {
        return remoteDoor(route).call(method, params, rest);
    }

    return callWorkHere(method, params, rest);
}

export async function depositWorkDoor(
    slot: SecretSlot,
    secret: string,
    options: Pick<WorkDoorCall, "caller" | "store"> = {}
): ReturnType<NonNullable<WorkDoor["deposit"]>> {
    const { store, ...rest } = options;
    const route = routeHere({
        ...(store !== undefined ? { store } : {}),
        project: slot.project,
        ...(options.caller !== undefined ? { caller: options.caller } : {}),
    });

    if (route.kind === "broken") {
        return refused("deposit", store, route);
    }

    if (route.kind === "server") {
        return remoteDoor(route).deposit(slot, secret, rest);
    }

    return depositWorkHere(slot, secret, rest);
}
