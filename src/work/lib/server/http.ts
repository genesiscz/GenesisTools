/**
 * The web door of the work store. The loopback dashboard and a hosted server run this one handler over the method
 * table that the CLI, the MCP tools and the service answer. A route has no behaviour of its own: the entry (`entry.ts`,
 * `people-entry.ts`) says who asks, then the route calls the door as that caller.
 */
import { decodedSegment } from "@app/work/ui/lib/search";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type WorkMethodName, workMethods } from "@genesiscz/utils/work/api";
import {
    ATTACHMENT_MAX_BYTES,
    attachmentPath,
    forgetAttachment,
    storeAttachment,
} from "@genesiscz/utils/work/attachments";
import type { WorkDoor, WorkDoorCall } from "@genesiscz/utils/work/door";
import { callBodySchema, WORK_API_PREFIX, WORK_API_VERSION } from "@genesiscz/utils/work/remote/routes";
import { type WorkFeed, workFeed } from "@genesiscz/utils/work/store/feed";
import { z } from "zod";
import { workServiceDoor } from "../../doors/service";
import type { Admitted, Entry } from "./entry";
import { boundedBody, authJson as json, authRefuse as refuse } from "./identity/types";
import { secretRoute } from "./secret";

const log = logger.child({ component: "work:http" });

const MAX_BODY_BYTES = 1_000_000;
/** A quiet events stream sends a ping this often; the server's idle timeout stays above it (`serve.ts`). */
export const EVENTS_PING_MS = 25_000;
/** Stored files a browser shows without running anything of theirs; every other one is saved, never rendered here. */
const INLINE_TYPES = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/|audio\/|application\/pdf|text\/plain)/;

/**
 * An uploaded HTML or SVG file would run its script with the owner's origin when a tab renders it. Such a file is a
 * download, and a sandbox policy covers a browser that renders it anyway.
 */
function storedFile(path: string): Response {
    const file = Bun.file(path);
    const headers: Record<string, string> = {
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
    };

    if (!INLINE_TYPES.test(file.type)) {
        headers["Content-Disposition"] = "attachment";
        headers["Content-Security-Policy"] = "sandbox";
    }

    return new Response(file, { headers });
}

function isMethod(name: string): name is WorkMethodName {
    return Object.hasOwn(workMethods, name);
}

/**
 * The change stream of an admitted caller. Admission is asked again before each change and each ping, so a person or a
 * device revoked while the stream is open gets nothing more: the stream ends instead. An access that changed is said
 * as its own event, because no journal row records it.
 */
function events(
    request: Request,
    feed: WorkFeed,
    admitted: Admitted,
    readmit: () => Promise<Admitted | Response>,
    build: string | undefined
): Response {
    let access = admitted.admitted?.access ?? null;
    const encoder = new TextEncoder();
    let stop = (): void => {};
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            let open = true;
            // One check at a time, in order, so a change is never sent after the check that ended the stream.
            let queue = Promise.resolve();
            const close = (): void => {
                stop();

                try {
                    controller.close();
                } catch (error) {
                    log.debug({ err: error }, "work events: the stream was closed already");
                }
            };
            const send = (text: string): void => {
                try {
                    controller.enqueue(encoder.encode(text));
                } catch (error) {
                    log.debug({ err: error }, "work events: the tab is gone, the stream stops");
                    stop();
                }
            };
            const sendAdmitted = (text: string): void => {
                queue = queue.then(async () => {
                    if (!open) {
                        return;
                    }

                    let now: Admitted | Response | null = null;

                    try {
                        now = await readmit();
                    } catch (error) {
                        log.warn({ err: error }, "work events: the admission check failed; the stream ends");
                    }

                    if (!open) {
                        return;
                    }

                    if (now === null || now instanceof Response) {
                        log.info("work events: the caller lost admission; the stream ends");
                        close();
                        return;
                    }

                    const current = now.admitted?.access ?? null;

                    if (current !== access) {
                        access = current;
                        send(event("access", { access }));
                    }

                    send(text);
                });
            };
            const event = (name: string, data: unknown): string =>
                `event: ${name}\ndata: ${SafeJSON.stringify(data, { strict: true })}\n\n`;

            send(event("hello", { seq: feed.head(), access, ...(build !== undefined ? { build } : {}) }));
            const unsubscribe = feed.subscribe((change) => sendAdmitted(event("changed", change)));
            const ping = setInterval(() => sendAdmitted(": ping\n\n"), EVENTS_PING_MS);
            stop = () => {
                open = false;
                clearInterval(ping);
                unsubscribe();
            };
            request.signal.addEventListener("abort", close, { once: true });
        },
        cancel() {
            stop();
        },
    });
    return new Response(stream, {
        headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
        },
    });
}

const shownItem = z.object({ item: z.object({ id: z.string(), project: z.string() }) });

/**
 * `POST /api/work/attach/<ref>?name=<file name>` with the file as the body: the door copies it into the store's folder
 * and points the item at the copy (kind "file"), as the admitted caller. A refused pointer takes the copy back.
 */
async function attachFile(input: {
    request: Request;
    ref: string;
    name: string;
    /** The caller's id of this write, which the events name, so that its own tab knows it again. */
    requestId: string | undefined;
    call: WorkDoor["call"];
    /** Asked again after the upload: access can be lost while the body arrives. */
    readmit(): Promise<Admitted | Response>;
}): Promise<Response> {
    const { request, ref, name, requestId, call, readmit } = input;

    const bytes = await boundedBody(
        request,
        ATTACHMENT_MAX_BYTES,
        "A file over 20 MB is not kept; attach its path instead."
    );

    if (bytes instanceof Response) {
        return bytes;
    }

    if (bytes.byteLength === 0) {
        return refuse(400, "body", "The file is empty.");
    }

    const uploader = await readmit();

    if (uploader instanceof Response) {
        return uploader;
    }

    const shown = await call("show", { ref }, { caller: uploader.caller(undefined, "unknown") });

    if (!shown.ok) {
        return json(200, shown);
    }

    const read = shownItem.safeParse(shown.data);

    if (!read.success) {
        return refuse(500, "show", "The item came back without its id.");
    }

    const { id, project } = read.data.item;
    // The read above waited too; the file is written and pointed at as who the caller is now.
    const admitted = await readmit();

    if (admitted instanceof Response) {
        return admitted;
    }

    const stored = storeAttachment({ item: id, name, bytes });
    const mime = request.headers.get("content-type");
    const reply = await call(
        "point",
        {
            ref: id,
            kind: "file",
            target: stored.path,
            label: name,
            ...(mime !== null && mime.length > 0 ? { mime } : {}),
        },
        { caller: admitted.caller(undefined, project), ...(requestId !== undefined ? { request: requestId } : {}) }
    );

    if (!reply.ok) {
        forgetAttachment(stored);
    }

    return json(200, reply);
}

/**
 * Answers a request under `/api/work`; `null` means the path is not this door's. The entry says who sends it; every
 * route then calls the door as that caller, so the loopback dashboard and a hosted server share each behaviour.
 */
export function createWorkHttpHandler(options: {
    entry: Entry;
    door?: WorkDoor;
    feed?: WorkFeed;
    /** The build of the page beside this door; the stream names it, so a tab that runs another one can say so. */
    build?: string;
}): (request: Request) => Promise<Response | null> {
    const { entry } = options;
    const door = options.door ?? workServiceDoor;
    const feed = (): WorkFeed => options.feed ?? workFeed();

    async function route(request: Request, url: URL): Promise<Response> {
        const owned = await entry.own(request, url);

        if (owned !== null) {
            return owned;
        }

        const path = url.pathname.slice(WORK_API_PREFIX.length);

        if (path === "/healthz") {
            if (request.method !== "GET") {
                return refuse(405, "method", "/healthz answers GET.");
            }

            const identity = entry
                .identity(request.headers.get("origin"))
                .map((provider) => ({ id: provider.id, face: provider.face }));
            return json(200, { ok: true, seq: feed().head(), api: WORK_API_VERSION, entry: entry.kind, identity });
        }

        const secretKind = /^\/secret\/([^/]+)$/.exec(path)?.[1];

        if (secretKind !== undefined) {
            return secretRoute({ request, url, kind: decodedSegment(secretKind), entry, door });
        }

        const kept = /^\/attachment\/([wh]_[a-z0-9]+)\/([^/]+)$/.exec(path);
        const attachTo = /^\/attach\/([^/]+)$/.exec(path)?.[1];
        const method = /^\/call\/([A-Za-z]+)$/.exec(path)?.[1];

        if (path !== "/events" && kept === null && attachTo === undefined && method === undefined) {
            return refuse(404, "not-found", `No route ${url.pathname}.`);
        }

        const verb = path === "/events" || kept !== null ? "GET" : "POST";

        if (request.method !== verb) {
            return refuse(405, "method", `${path} answers ${verb}.`);
        }

        if (method !== undefined && !isMethod(method)) {
            return refuse(400, "unknown-method", `No method ${method}.`);
        }

        const write = attachTo !== undefined || (method !== undefined && workMethods[method].effect !== "read");
        const readmit = () => entry.admit(request, { write });
        const admitted = await readmit();

        if (admitted instanceof Response) {
            return admitted;
        }

        if (path === "/events") {
            return events(request, feed(), admitted, readmit, options.build);
        }

        if (kept !== null) {
            const file = attachmentPath(kept[1], decodedSegment(kept[2]));
            return file === null ? refuse(404, "not-found", "No such stored file.") : storedFile(file);
        }

        if (attachTo !== undefined) {
            return attachFile({
                request,
                ref: decodedSegment(attachTo),
                name: url.searchParams.get("name") ?? "attachment",
                requestId: url.searchParams.get("request") ?? undefined,
                call: door.call,
                readmit,
            });
        }

        if (method === undefined || !isMethod(method)) {
            return refuse(404, "not-found", `No route ${url.pathname}.`);
        }

        return callRoute({ request, method, call: door.call, readmit });
    }

    return async (request) => {
        const url = new URL(request.url);

        if (url.pathname !== WORK_API_PREFIX && !url.pathname.startsWith(`${WORK_API_PREFIX}/`)) {
            return null;
        }

        const cors = entry.cors(request);

        if (request.method === "OPTIONS") {
            return Object.keys(cors).length > 0
                ? new Response(null, { status: 204, headers: cors })
                : refuse(405, "method", "No cross-origin client is listed for this origin.");
        }

        const response = await route(request, url);

        for (const [name, value] of Object.entries(cors)) {
            response.headers.set(name, value);
        }

        return response;
    };
}

/** `POST /api/work/call/<method>` with `{ params, call?, caller? }`: one call of the method table as the admitted caller. */
async function callRoute(input: {
    request: Request;
    method: WorkMethodName;
    call: WorkDoor["call"];
    /** Asked again after the body: access can be lost while it arrives. */
    readmit(): Promise<Admitted | Response>;
}): Promise<Response> {
    const { request, method, call, readmit } = input;
    const read = await boundedBody(request, MAX_BODY_BYTES, "The body is over the limit.");

    if (read instanceof Response) {
        return read;
    }

    const text = new TextDecoder().decode(read);
    let raw: unknown;

    try {
        raw = text.trim().length > 0 ? SafeJSON.parse(text, { strict: true }) : {};
    } catch (error) {
        log.debug({ err: error }, "work door: a body that is not JSON");
        return refuse(400, "body", "The body is not JSON.");
    }

    const body = callBodySchema.safeParse(raw);

    if (!body.success) {
        return refuse(400, "body", z.prettifyError(body.error));
    }

    const params = workMethods[method].params.safeParse(body.data.params ?? {});

    if (!params.success) {
        return refuse(400, "params", z.prettifyError(params.error));
    }

    const asked = body.data.call ?? {};
    const own = body.data.params?.project;
    const project = asked.project ?? (typeof own === "string" ? own : "unknown");
    const parent = body.data.params?.parent;

    // A new item needs a home: the call's project, or a parent to take it from. Without either it would land in
    // a project named "unknown" that then shows in the sidebar (W3-9).
    if ((method === "add" || method === "spot") && project === "unknown" && typeof parent !== "string") {
        return refuse(400, "project", "A new item names its project (call.project) or a parent to take it from.");
    }

    const admitted = await readmit();

    if (admitted instanceof Response) {
        return admitted;
    }

    const doorCall: WorkDoorCall = {
        ...(asked.request !== undefined ? { request: asked.request } : {}),
        ...(asked.dryRun === true ? { dryRun: true } : {}),
        ...(asked.ownerSaid !== undefined ? { ownerSaid: asked.ownerSaid } : {}),
        ...(asked.override !== undefined ? { override: asked.override } : {}),
        caller: admitted.caller(body.data.caller, project),
    };
    // The raw params go on, so the method table's door warns about a key its schema drops (PARAM_IGNORED).
    return json(200, await call(method, body.data.params ?? {}, doorCall));
}
