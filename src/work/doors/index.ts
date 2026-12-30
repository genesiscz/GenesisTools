/**
 * The ONE call of every surface of this machine: the CLI, the MCP tools, the REPL, the actions service and the trigger
 * daemon. It asks `stores.json` which store the call goes to, then calls this machine's door or the server's. With no
 * file, a call without a store name is local and reads nothing else.
 */

import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { errorDiagnostic, failReply, type Reply } from "@genesiscz/utils/output/reply";
import type { WorkMethodName } from "@genesiscz/utils/work/api";
import type { Caller, SecretSlot, WorkDoor, WorkDoorCall } from "@genesiscz/utils/work/door";
import { refersToEarlierCall } from "@genesiscz/utils/work/handlers";
import { actorHere } from "../adapters/actor";
import { LOCAL_STORE, loadStores, storesPath } from "../lib/stores";
import { blockedReadHere, everyStoreRead, paramsOfStore } from "./every";
import { remoteDoor } from "./remote";
import { routeOf, type StoreRoute, sameStore } from "./route";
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

/** The reply of a route that leads nowhere; nothing was read or written. */
export function refusedRoute(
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

function fieldOf(value: unknown, key: string): unknown {
    return value !== null && typeof value === "object" && Object.hasOwn(value, key)
        ? Reflect.get(value, key)
        : undefined;
}

/** The reads where `all` switches the `projects` filter off. In other methods `all` means something else. */
const ALL_DROPS_PROJECTS: ReadonlySet<string> = new Set(["facets", "outline"]);

/** The projects one method's params name: `project`, `projects`, and the `scope` of `tagSet`. */
function projectsOf(method: string, params: unknown): string[] {
    const dropped = ALL_DROPS_PROJECTS.has(method) && fieldOf(params, "all") === true;
    const several = dropped ? undefined : fieldOf(params, "projects");
    const named = [
        fieldOf(params, "project"),
        ...(typeof several === "string" ? several.split(",") : Array.isArray(several) ? several : []),
        ...(method === "tagSet" ? [fieldOf(params, "scope")] : []),
    ];
    return named.flatMap((name) => (typeof name === "string" && name.trim() !== "" ? [name.trim()] : []));
}

/**
 * The projects that decide where a call goes; they win over the folder the caller is in. `undefined` stands for the
 * folder's project: a call that names none, or a batch call beside one that names a project.
 */
function namedProjects(method: string, params: unknown): (string | undefined)[] {
    const calls = method === "batch" ? fieldOf(params, "calls") : undefined;

    if (!Array.isArray(calls)) {
        const named = projectsOf(method, params);
        return named.length > 0 ? named : [undefined];
    }

    const perCall = calls.map((call) => {
        const inner = fieldOf(call, "params");
        // A call that works on what an earlier call made ("$2") goes where that call goes.
        return { named: projectsOf(String(fieldOf(call, "method")), inner), follows: refersToEarlierCall(inner) };
    });

    if (perCall.every((call) => call.named.length === 0)) {
        return [undefined];
    }

    return perCall.flatMap((call) => (call.named.length > 0 ? call.named : call.follows ? [] : [undefined]));
}

/**
 * For a command that reads, waits for the person, then writes: a refusal when the write would now go to another store
 * than the one that was read. Ask right before the write.
 */
export function movedStore(
    verb: string,
    before: StoreRoute,
    ask: Parameters<typeof routeHere>[0]
): Reply<never> | undefined {
    if (sameStore(before, routeHere(ask))) {
        return undefined;
    }

    return failReply(verb, [
        errorDiagnostic(
            "STORE_CHANGED",
            "The store of this project changed while the command waited. Nothing was written; run it again."
        ),
    ]);
}

export async function callWorkDoor(
    method: WorkMethodName,
    params: unknown,
    options: WorkDoorCall & { quiet?: boolean } = {}
): Promise<Reply<unknown>> {
    const { store, ...rest } = options;
    const everywhere = store === undefined ? everyStoreRead(method, params, rest) : undefined;

    if (everywhere !== undefined) {
        return everywhere();
    }

    const routes = namedProjects(method, params).map((project) =>
        routeHere({
            ...(store !== undefined ? { store } : {}),
            ...(project !== undefined ? { project } : {}),
            ...(options.caller !== undefined ? { caller: options.caller } : {}),
        })
    );
    const broken = routes.find((route) => route.kind === "broken");

    if (broken !== undefined) {
        return refusedRoute(method, store, broken);
    }

    // The folder's store when nothing decides, which a batch reaches only when its first call names "$n".
    const route = routes[0] ?? routeHere({ ...(store !== undefined ? { store } : {}) });

    if (routes.some((other) => !sameStore(route, other))) {
        return failReply(method, [
            errorDiagnostic(
                "STORE_MIXED",
                `The call names projects of different stores. Nothing was read or written. Make one call per store, or name one with --store. See ${toolCommand("work store list")}.`
            ),
        ]);
    }

    const own = paramsOfStore(method, params, route.kind === "server" ? route.name : LOCAL_STORE);

    if (!("params" in own)) {
        return own;
    }

    if (route.kind === "server") {
        return remoteDoor(route).call(method, own.params, rest);
    }

    // With --store local the call asks for this machine's facts as they are.
    const blocked = store === undefined ? blockedReadHere(method, own.params, rest) : undefined;
    return blocked === undefined ? callWorkHere(method, own.params, rest) : blocked();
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
        return refusedRoute("deposit", store, route);
    }

    if (route.kind === "server") {
        return remoteDoor(route).deposit(slot, secret, rest);
    }

    return depositWorkHere(slot, secret, rest);
}
