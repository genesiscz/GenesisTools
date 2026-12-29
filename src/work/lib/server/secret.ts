/**
 * `PUT /api/work/secret/<kind>?<the slot's fields>` with the secret as a text body: one secret into the vault of the
 * machine that runs the store, through the door's `deposit`. Not a method: a method's params reach logs, the journal
 * and transcripts. The route never logs, echoes or keeps the secret; the reply names the slot kind only.
 */
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { ActorClaims, WorkDoor } from "@genesiscz/utils/work/door";
import {
    actorClaimsSchema,
    type SecretSlot,
    secretSlotSchema,
    WORK_CALLER_HEADER,
} from "@genesiscz/utils/work/remote/routes";
import { z } from "zod";
import type { Entry } from "./entry";
import { authJson, authRefuse, boundedBody } from "./identity/types";

const log = logger.child({ component: "work:secret-route" });

/** A token or an API key fits; a body over this is refused before it is read in full. */
export const SECRET_MAX_BYTES = 8_192;

/** The slot of a request: its kind from the path, its other fields from the query (`secretQueryOf`). */
function slotOf(kind: string, query: URLSearchParams): SecretSlot | Response {
    const raw: Record<string, unknown> = { kind };

    for (const [key, value] of query) {
        if (key === "kind") {
            return authRefuse(400, "slot", "The kind is part of the path, not of the query.");
        }

        if (key === "use") {
            if (value !== "true" && value !== "false") {
                return authRefuse(400, "slot", "use is true or false.");
            }

            raw.use = value === "true";
            continue;
        }

        raw[key] = value;
    }

    const slot = secretSlotSchema.safeParse(raw);
    return slot.success ? slot.data : authRefuse(400, "slot", z.prettifyError(slot.error));
}

/** What the request says of its caller (`WORK_CALLER_HEADER`). A header that does not read is refused, not skipped. */
function claimsOf(request: Request): ActorClaims | undefined | Response {
    const header = request.headers.get(WORK_CALLER_HEADER);

    if (header === null) {
        return undefined;
    }

    try {
        const claims = actorClaimsSchema.safeParse(SafeJSON.parse(decodeURIComponent(header), { strict: true }));

        if (claims.success) {
            return claims.data;
        }
    } catch (error) {
        log.debug({ err: error }, "work secret route: the caller header does not read");
    }

    return authRefuse(400, "caller", "The caller header does not read.");
}

export async function secretRoute(input: {
    request: Request;
    url: URL;
    kind: string;
    entry: Entry;
    door: WorkDoor;
}): Promise<Response> {
    const { request, url, kind, entry, door } = input;

    if (request.method !== "PUT") {
        return authRefuse(405, "method", "A secret is a PUT.");
    }

    // A caller without access is refused before the body is read.
    const admitted = await entry.admit(request, { write: true });

    if (admitted instanceof Response) {
        return admitted;
    }

    const slot = slotOf(kind, url.searchParams);

    if (slot instanceof Response) {
        return slot;
    }

    const claims = claimsOf(request);

    if (claims instanceof Response) {
        return claims;
    }

    const bytes = await boundedBody(request, SECRET_MAX_BYTES, "A secret over 8 KB is not taken.");

    if (bytes instanceof Response) {
        return bytes;
    }

    // An empty body keeps the secret the slot already has (the deposit answers NO_TOKEN when there is none), so a
    // client can save the slot's other fields, or switch to it, without pasting the secret again.
    const secret = new TextDecoder().decode(bytes).trim();

    if (door.deposit === undefined) {
        return authRefuse(501, "no-deposit", "This door takes no secret.");
    }

    // Asked again after the body: the right to save can be lost while it arrives.
    const current = await entry.admit(request, { write: true });

    if (current instanceof Response) {
        return current;
    }

    // The slot's gate refuses an agent (HUMAN_ONLY). Like the claims of a call, this is what the machine says.
    const caller = current.caller(claims, slot.project);
    return authJson(200, await door.deposit(slot, secret, { caller }));
}
