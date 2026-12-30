/**
 * The door of a store on a server, over the wire client. It says who calls as claims; the server decides the person
 * from the device token, which lives in this machine's vault and is read only when a request is sent.
 */
import { randomUUID } from "node:crypto";
import { logger } from "@genesiscz/utils/logger";
import { errorDiagnostic, failReply, type Reply } from "@genesiscz/utils/output/reply";
import { secrets } from "@genesiscz/utils/security";
import { workMethods } from "@genesiscz/utils/work/api";
import type { ActorClaims, Caller, WorkDoor } from "@genesiscz/utils/work/door";
import {
    WorkCallError,
    WorkOfflineError,
    type WorkServerClient,
    workServerClient,
} from "@genesiscz/utils/work/remote/client";
import { actorOf } from "../adapters/actor";
import { t3Lineage } from "../adapters/lineage";
import type { StoreRoute } from "./route";

const log = logger.child({ component: "work:remote-door" });

export type ServerRoute = Extract<StoreRoute, { kind: "server" }>;

/** The calling session as the wire says it. A person caller is an entry's and never leaves this machine. */
async function claimsOf(
    caller: Exclude<Caller, { kind: "person" }>,
    model: boolean
): Promise<{ claims: ActorClaims; project: string }> {
    const { actor, project } = actorOf(caller, { model });
    let lineage: string[] = [];

    if (actor.kind === "agent") {
        try {
            lineage = await t3Lineage().leadSessions({
                sessionId: actor.sessionId,
                parentThreadId: actor.host?.parentThreadId ?? null,
            });
        } catch (error) {
            log.warn({ err: error }, "work remote door: the lead sessions do not read; none are claimed");
        }
    }

    return {
        project,
        claims: {
            kind: actor.kind === "agent" ? "agent" : "owner",
            harness: actor.harness,
            sessionId: actor.sessionId,
            sessionTitle: actor.sessionTitle,
            model: actor.model,
            host: actor.host,
            subagentId: actor.subagentId,
            branch: actor.branch,
            commitSha: actor.commitSha,
            ...(lineage.length > 0 ? { lineage } : {}),
        },
    };
}

async function storeToken(route: ServerRoute): Promise<string> {
    const token = await (await secrets()).get(route.token.path);

    if (token === undefined) {
        throw new Error(
            `The vault holds no token at ${route.token.path}: the store was left while the call waited, or join it again.`
        );
    }

    return token;
}

/** A call that got no reply of the store, as a reply. */
function failed(verb: string, route: ServerRoute, error: unknown, request?: string): Reply<never> {
    if (error instanceof WorkCallError) {
        return failReply(verb, error.diagnostics);
    }

    const where = `the store ${route.name} (${route.url})`;

    if (error instanceof WorkOfflineError) {
        // A deposit has no request id: the same secret saved twice changes nothing.
        const repeat =
            request !== undefined
                ? `a repeat with --request-id ${request} writes it once.`
                : "saving the same one again is safe.";
        const outcome = error.kind === "write" ? ` The write may not be saved; ${repeat}` : "";
        return failReply(verb, [errorDiagnostic("STORE_OFFLINE", `No answer from ${where}.${outcome}`)]);
    }

    log.warn({ err: error, store: route.name }, "work remote door: the call did not start");
    const reason = error instanceof Error ? error.message : String(error);
    return failReply(verb, [errorDiagnostic("STORE_TOKEN", `Cannot call ${where}: ${reason}`)]);
}

function personRefusal(verb: string): Reply<never> {
    return failReply(verb, [
        errorDiagnostic("NO_CAPABILITY", "A person calls a store through its own server, not through another one."),
    ]);
}

export function remoteDoor(route: ServerRoute, deps: { client?: WorkServerClient } = {}): Required<WorkDoor> {
    const client =
        deps.client ?? workServerClient({ base: route.url, auth: { kind: "bearer", token: () => storeToken(route) } });

    return {
        async call(method, params, options = {}) {
            const caller = options.caller ?? { kind: "here" };

            if (caller.kind === "person") {
                return personRefusal(method);
            }

            const read = workMethods[method].effect === "read";
            const dryRun = options.dryRun === true;
            // The id is made before the first attempt, so the client's one retry writes once.
            const request = options.request ?? (read || dryRun ? undefined : randomUUID());
            const { claims, project } = await claimsOf(caller, !read);

            try {
                return await client.call(method, params, {
                    caller: claims,
                    call: {
                        project,
                        ...(request !== undefined ? { request } : {}),
                        ...(dryRun ? { dryRun: true } : {}),
                        ...(options.ownerSaid !== undefined ? { ownerSaid: options.ownerSaid } : {}),
                        ...(options.override !== undefined ? { override: options.override } : {}),
                    },
                });
            } catch (error) {
                return failed(method, route, error, request);
            }
        },

        async deposit(slot, secret, options = {}) {
            const caller = options.caller ?? { kind: "here" };

            if (caller.kind === "person") {
                return personRefusal("deposit");
            }

            const { claims } = await claimsOf(caller, false);

            // The server refuses an agent too; refusing here keeps the secret on this machine.
            if (claims.kind === "agent") {
                return failReply("deposit", [
                    errorDiagnostic("HUMAN_ONLY", "A person saves a secret on a server store, not an agent."),
                ]);
            }

            try {
                return await client.deposit(slot, secret, { caller: claims });
            } catch (error) {
                return failed("deposit", route, error);
            }
        },
    };
}
