/**
 * How a request to the work door proves its sender. The loopback dashboard and a hosted server run the same handler
 * (`http.ts`); only the entry differs. The loopback entry is the checks of a dashboard on this Mac: the Host, the
 * Origin and the surface header. The people entry (`people-entry.ts`) admits a person by a device token.
 */

import type { ActorClaims, Caller } from "@genesiscz/utils/work/door";
import type { AdmittedPerson } from "@genesiscz/utils/work/people/types";
import { WORK_SURFACE_HEADER } from "@genesiscz/utils/work/remote/client";
import { authRefuse } from "./identity/types";

/** The value of the surface header on a write of a page of the work web. */
export const WORK_SURFACE = "web";

/** What `admit` gives a route that may go on: the caller of its door call, and the person when there is one. */
export interface Admitted {
    caller(claims: ActorClaims | undefined, project: string): Caller;
    admitted: AdmittedPerson | null;
}

/** One provider as the join screen draws it: `healthz.identity`. */
export interface EntryIdentity {
    id: string;
    face: "code" | "ceremony" | "redirect";
}

export interface Entry {
    readonly kind: "loopback" | "people";
    /**
     * The identity providers a page of this origin can join with (null: the server's own page, which sends none on a
     * read); none on the loopback.
     */
    identity(origin: string | null): readonly EntryIdentity[];
    /**
     * The entry's own answer before any route: its routes under /api/work/auth/, or a refusal of a request it never
     * lets through (the loopback's foreign Host or Origin). null: a route of the handler answers.
     */
    own(request: Request, url: URL): Promise<Response | null>;
    /** Who sends the request; a Response is the refusal to send. `write`: the route changes the store. */
    admit(request: Request, ask: { write: boolean }): Promise<Admitted | Response>;
    /** The CORS headers of an answer to this request; empty when its origin is not a listed client. */
    cors(request: Request): Record<string, string>;
}

/** True when the request carries the header a page of the work web sets on a write. */
export function hasSurfaceHeader(request: Request): boolean {
    return request.headers.get(WORK_SURFACE_HEADER) === WORK_SURFACE;
}

export function surfaceRefusal(): Response {
    return authRefuse(403, "surface", `A write needs a listed origin and the header ${WORK_SURFACE_HEADER}: web.`);
}

/**
 * The dashboard of this Mac. Accepted limit: a local process that forges the Origin header can write through this
 * door as the owner. The same process can already write the database file.
 */
export function loopbackEntry(options: { allowedOrigins: readonly string[] }): Entry {
    const origins = new Set(options.allowedOrigins);
    const hosts = new Set(options.allowedOrigins.map((origin) => new URL(origin).host));

    return {
        kind: "loopback",
        identity: () => [],

        async own(request, url) {
            // A page of another site may not read the store either, and a foreign name that points at this port is not us.
            const origin = request.headers.get("origin");
            const host = request.headers.get("host") ?? url.host;

            if (!hosts.has(host) || (origin !== null && !origins.has(origin))) {
                return authRefuse(403, "origin", "This request does not come from a page of this dashboard.");
            }

            return null;
        },

        async admit(request, ask) {
            if (ask.write && (request.headers.get("origin") === null || !hasSurfaceHeader(request))) {
                return authRefuse(
                    403,
                    "surface",
                    `A write needs this dashboard's origin and the header ${WORK_SURFACE_HEADER}: web.`
                );
            }

            // The owner at the surface web: no call takes the identity of the session that started the server.
            return {
                caller: (_claims, project) => ({ kind: "surface", project, surface: WORK_SURFACE }),
                admitted: null,
            };
        },

        cors() {
            return {};
        },
    };
}
