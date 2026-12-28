/**
 * Where the web client finds its work server. One build runs against any server: `work-client.json` beside
 * `index.html` names it, and with no file the server is the page's own origin (the dashboard of today). This is the
 * only place of the web client that builds a server address.
 */
import { SafeJSON } from "@genesiscz/utils/json";
import { type ClientAuth, type WorkServerClient, workServerClient } from "@genesiscz/utils/work/remote/client";
import type { Healthz } from "@genesiscz/utils/work/remote/routes";
import { z } from "zod";

/** The Vite mode of the web client build (`tools work client build`); the dashboard runs in any other mode. */
export const WORK_CLIENT_MODE = "client";

/** The Vite mode of the page that this Mac's dashboard serves: the same static shell, on the server of its origin. */
export const WORK_LOOPBACK_MODE = "loopback";

/** The file beside `index.html` that names the server; read from the root, because every page path serves the shell. */
export const WORK_CLIENT_FILE = "/work-client.json";

const clientFileSchema = z.object({ server: z.url() });
export type WorkClientFile = z.infer<typeof clientFileSchema>;

export interface Connection {
    base: string;
    entry: "loopback" | "people";
    api: 1;
    identity: Healthz["identity"];
    client: WorkServerClient;
}

/** The server of a file's text, or null when the text is not a file of this shape (a missing file, an HTML page). */
export function serverOfFile(text: string): string | null {
    let value: unknown;

    try {
        value = SafeJSON.parse(text, { strict: true });
    } catch (error) {
        console.debug("[work] work-client.json is not JSON", error);
        return null;
    }

    const file = clientFileSchema.safeParse(value);

    if (!file.success) {
        console.warn("[work] work-client.json names no server; the page's own server is used", file.error);
        return null;
    }

    return file.data.server.replace(/\/+$/, "");
}

/** The answers of a static host that has no such file: 404, and 403 from a bucket that does not list its keys. */
const NO_FILE = new Set([403, 404, 410]);

/**
 * The base address of the work server: the server that `work-client.json` names, else `origin`. A host that has no
 * such file answers 404 (or 403, see NO_FILE), or its page shell for every path; both mean "this origin". Any other
 * failure (no answer, a timeout, a 5xx, a body that breaks off) throws: the tab does not know its server yet.
 */
export async function resolveServerBase(options: { origin: string; fetch?: typeof fetch }): Promise<string> {
    const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    let response: Response;

    try {
        response = await fetchFn(new URL(WORK_CLIENT_FILE, options.origin), {
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
        });
    } catch (error) {
        throw new Error("work-client.json could not be read", { cause: error });
    }

    if (NO_FILE.has(response.status)) {
        return options.origin;
    }

    if (!response.ok) {
        throw new Error(`work-client.json answered ${response.status}`);
    }

    return serverOfFile(await response.text()) ?? options.origin;
}

/** How the client proves its sender: nothing at its own origin (the loopback door), the cookie at another server. */
export function authFor(base: string, origin: string): ClientAuth {
    return base === origin || base === "" ? { kind: "none" } : { kind: "cookie" };
}

/** The fetch of this moment: a test or a tool may replace the global one after the client was built. */
const currentFetch: typeof fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => globalThis.fetch(input, init),
    { preconnect: globalThis.fetch.preconnect }
);

/**
 * One promise of `make`, shared by every call while it is pending or fulfilled. A rejected one is dropped, so the
 * next call makes it again instead of failing for the life of the tab.
 */
export function onceUntilFailed<T>(make: () => Promise<T>): () => Promise<T> {
    let held: Promise<T> | null = null;

    return () => {
        if (held === null) {
            const made = make();
            held = made;
            made.catch((error: unknown) => {
                console.debug("[work] dropped a failed promise; the next call makes it again", error);

                if (held === made) {
                    held = null;
                }
            });
        }

        return held;
    };
}

let resolvedBase = "";

/**
 * The server base once `workClient()` has resolved it, else "" (the page's own origin). For code that must build an
 * address at once (an image source, the event stream); the client build resolves it before its first screen.
 */
export function serverBase(): string {
    return resolvedBase;
}

/**
 * The one client of this tab, built once from `work-client.json` and the page's origin. The dashboard has no such
 * file (its server is always its own origin), and with no page (a test, a prerender) the addresses stay relative.
 */
export const workClient: () => Promise<WorkServerClient> = onceUntilFailed(async () => {
    const origin = typeof window === "undefined" ? null : window.location.origin;
    const server =
        origin === null || import.meta.env.MODE !== WORK_CLIENT_MODE
            ? ""
            : await resolveServerBase({ origin, fetch: currentFetch });
    resolvedBase = server === origin ? "" : server;
    baseKnown.resolve(resolvedBase);
    return workServerClient({ base: server, auth: authFor(server, origin ?? ""), fetch: currentFetch });
});

/** A value that arrives once: each listener runs when it is there, at once when it is there already. */
export function arrival<T>(): { resolve(value: T): void; when(run: (value: T) => void): () => void } {
    let held: { value: T } | null = null;
    const waiting = new Set<(value: T) => void>();
    return {
        resolve(value) {
            held = { value };

            for (const run of waiting) {
                run(value);
            }

            waiting.clear();
        },
        when(run) {
            if (held !== null) {
                run(held.value);
                return () => {};
            }

            waiting.add(run);
            return () => {
                waiting.delete(run);
            };
        },
    };
}

const baseKnown = arrival<string>();

/**
 * Runs `run` once the server base is known, whichever call resolves it; `failed` when the discovery this asks for
 * fails. For a connection that is opened once and must not open at the page's own origin by guess.
 */
export function whenServerBase(run: (base: string) => void, failed: () => void): () => void {
    let open = true;
    const cancel = baseKnown.when(run);
    workClient().catch((error: unknown) => {
        console.debug("[work] the server of this tab is not known yet", error);

        if (open) {
            failed();
        }
    });
    return () => {
        open = false;
        cancel();
    };
}

/** The server of this tab and what it says of itself (its entry and its ways to sign in). */
export async function connect(): Promise<Connection> {
    const client = await workClient();
    const health = await client.healthz();
    return { base: client.base, entry: health.entry, api: health.api, identity: health.identity, client };
}
