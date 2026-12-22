/**
 * The web door of the work store. The loopback dashboard and a hosted server run this one handler over the method
 * table that the CLI, the MCP tools and the service answer. A route has no behaviour of its own: the entry (`entry.ts`,
 * `people-entry.ts`) says who asks, then the route calls the door as that caller.
 */
import { decodedSegment } from "@app/work/ui/lib/search";
import {
    RequestBodyTimeoutError,
    RequestBodyTooLargeError,
    readBoundedWebBody,
} from "@genesiscz/utils/http/bounded-body";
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
import { authJson as json, authRefuse as refuse } from "./identity/types";
import { secretRoute } from "./secret";

const log = logger.child({ component: "work:http" });

const MAX_BODY_BYTES = 1_000_000;
const PING_MS = 25_000;
/** Stored files a browser shows without running anything of theirs; every other one is saved, never rendered here. */
const INLINE_TYPES = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/|audio\/|application\/pdf|text\/plain)/;

/** The body while it stays under `maxBytes`: the read stops, and the stream is cancelled, at the first byte over it. */
async function boundedBody(request: Request, maxBytes: number, over: string): Promise<Uint8Array | Response> {
    try {
        return await readBoundedWebBody(request, maxBytes);
    } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
            return refuse(413, "too-large", over);
        }

        if (error instanceof RequestBodyTimeoutError) {
            return refuse(408, "timeout", "The body did not arrive in time.");
        }

        throw error;
    }
}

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

function events(request: Request, feed: WorkFeed): Response {
    const encoder = new TextEncoder();
    let stop = (): void => {};
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            const send = (text: string): void => {
                try {
                    controller.enqueue(encoder.encode(text));
                } catch (error) {
                    log.debug({ err: error }, "work events: the tab is gone, the stream stops");
                    stop();
                }
            };
            const event = (name: string, data: unknown): void =>
                send(`event: ${name}\ndata: ${SafeJSON.stringify(data, { strict: true })}\n\n`);

            event("hello", { seq: feed.head() });
            const unsubscribe = feed.subscribe((change) => event("changed", change));
            const ping = setInterval(() => send(": ping\n\n"), PING_MS);
            stop = () => {
                clearInterval(ping);
                unsubscribe();
            };
            request.signal.addEventListener(
                "abort",
                () => {
                    stop();

                    try {
                        controller.close();
                    } catch (error) {
                        log.debug({ err: error }, "work events: the stream was closed already");
                    }
                },
                { once: true }
            );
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
    call: WorkDoor["call"];
    admitted: Admitted;
}): Promise<Response> {
    const { request, ref, name, call, admitted } = input;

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

    const shown = await call("show", { ref }, { caller: admitted.caller(undefined, "unknown") });

    if (!shown.ok) {
        return json(200, shown);
    }

    const read = shownItem.safeParse(shown.data);

    if (!read.success) {
        return refuse(500, "show", "The item came back without its id.");
    }

    const { id, project } = read.data.item;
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
        { caller: admitted.caller(undefined, project) }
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

            const identity = entry.identity.map((provider) => ({ id: provider.id, face: provider.face }));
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
        const admitted = await entry.admit(request, { write });

        if (admitted instanceof Response) {
            return admitted;
        }

        if (path === "/events") {
            return events(request, feed());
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
                call: door.call,
                admitted,
            });
        }

        if (method === undefined || !isMethod(method)) {
            return refuse(404, "not-found", `No route ${url.pathname}.`);
        }

        return callRoute({ request, method, call: door.call, admitted });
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
    admitted: Admitted;
}): Promise<Response> {
    const { request, method, call, admitted } = input;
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
