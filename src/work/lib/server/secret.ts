/**
 * `PUT /api/work/secret/<kind>?<the slot's fields>` with the secret as a text body: one secret into the vault of the
 * machine that runs the store, through the door's `deposit`. Not a method: a method's params reach logs, the journal
 * and transcripts. The route never logs, echoes or keeps the secret; the reply names the slot kind only.
 */
import type { WorkDoor } from "@genesiscz/utils/work/door";
import { type SecretSlot, secretSlotSchema } from "@genesiscz/utils/work/remote/routes";
import { z } from "zod";
import type { Entry } from "./entry";
import { authJson, authRefuse } from "./identity/types";

/** A token or an API key fits; a body over this is refused before it is read in full. */
export const SECRET_MAX_BYTES = 8_192;

/** The slot of a request: its kind from the path, its other fields from the query (`secretQueryOf`). */
function slotOf(kind: string, query: URLSearchParams): SecretSlot | Response {
    const raw: Record<string, unknown> = { kind };

    for (const [key, value] of query) {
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

    const admitted = await entry.admit(request, { write: true });

    if (admitted instanceof Response) {
        return admitted;
    }

    const slot = slotOf(kind, url.searchParams);

    if (slot instanceof Response) {
        return slot;
    }

    if (Number(request.headers.get("content-length") ?? "0") > SECRET_MAX_BYTES) {
        return authRefuse(413, "too-large", "A secret over 8 KB is not taken.");
    }

    const bytes = new Uint8Array(await request.arrayBuffer());

    if (bytes.byteLength > SECRET_MAX_BYTES) {
        return authRefuse(413, "too-large", "A secret over 8 KB is not taken.");
    }

    // An empty body keeps the secret the slot already has (the deposit answers NO_TOKEN when there is none), so a
    // client can save the slot's other fields, or switch to it, without pasting the secret again.
    const secret = new TextDecoder().decode(bytes).trim();

    if (door.deposit === undefined) {
        return authRefuse(501, "no-deposit", "This door takes no secret.");
    }

    const caller = admitted.caller(undefined, slot.project);
    return authJson(200, await door.deposit(slot, secret, { caller }));
}
