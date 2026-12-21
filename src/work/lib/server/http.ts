/**
 * The web door of the work store. The dashboard's server process answers the method table that the CLI, the MCP tools
 * and the service answer. A route has no behaviour of its own: it checks who asks, then calls `callWorkHere` as the
 * owner at the surface "web", so no call takes the identity of the session that started the server.
 *
 * Accepted limit: a local process that forges the Origin header can write through this door as the owner. The same
 * process can already write the database file.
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
import { type WorkFeed, workFeed } from "@genesiscz/utils/work/store/feed";
import { z } from "zod";
import { callWorkHere } from "../../doors/service";

const log = logger.child({ component: "work:http" });

export const WORK_API_PREFIX = "/api/work";
/** A write carries this header with the value "web": a plain form post of another page cannot set it. */
export const WORK_SURFACE_HEADER = "x-work-surface";
export const WORK_SURFACE = "web";

const MAX_BODY_BYTES = 1_000_000;
const PING_MS = 25_000;
/** Stored files a browser shows without running anything of theirs; every other one is saved, never rendered here. */
const INLINE_TYPES = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/|audio\/|application\/pdf|text\/plain)/;

const bodySchema = z.object({
    params: z.record(z.string(), z.unknown()).optional(),
    call: z
        .object({
            request: z.string().optional(),
            dryRun: z.boolean().optional(),
            ownerSaid: z.string().optional(),
            project: z.string().optional(),
        })
        .optional(),
});

export interface WorkHttpOptions {
    /** The origins of this dashboard's own pages, such as http://127.0.0.1:3078 and http://localhost:3078. */
    allowedOrigins: readonly string[];
    /** The door a call goes through; `callWorkHere` when absent. */
    call?: WorkDoor["call"];
    /** The journal feed of the events route; the feed of this process when absent. */
    feed?: WorkFeed;
}

function json(status: number, body: unknown): Response {
    return new Response(SafeJSON.stringify(body, { strict: true }), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
}

function refuse(status: number, error: string, message: string): Response {
    return json(status, { error, message });
}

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
 * and points the item at the copy (kind "file"), as the owner at the surface web. A refused pointer takes the copy back.
 */
async function attachFile(request: Request, ref: string, name: string, call: WorkDoor["call"]): Promise<Response> {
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

    const shown = await call("show", { ref }, {});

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
        { atSurface: { project, surface: WORK_SURFACE } }
    );

    if (!reply.ok) {
        forgetAttachment(stored);
    }

    return json(200, reply);
}

/** Answers a request under `/api/work`; `null` means the path is not this door's. */
export function createWorkHttpHandler(options: WorkHttpOptions): (request: Request) => Promise<Response | null> {
    const call = options.call ?? callWorkHere;
    const feed = (): WorkFeed => options.feed ?? workFeed();
    const origins = new Set(options.allowedOrigins);
    const hosts = new Set(options.allowedOrigins.map((origin) => new URL(origin).host));

    return async (request) => {
        const url = new URL(request.url);

        if (url.pathname !== WORK_API_PREFIX && !url.pathname.startsWith(`${WORK_API_PREFIX}/`)) {
            return null;
        }

        // A page of another site may not read the store either, and a foreign name that points at this port is not us.
        const origin = request.headers.get("origin");
        const host = request.headers.get("host") ?? url.host;

        if (!hosts.has(host) || (origin !== null && !origins.has(origin))) {
            return refuse(403, "origin", "This request does not come from a page of this dashboard.");
        }

        const route = url.pathname.slice(WORK_API_PREFIX.length);

        if (route === "/healthz" || route === "/events") {
            if (request.method !== "GET") {
                return refuse(405, "method", `${route} answers GET.`);
            }

            return route === "/events" ? events(request, feed()) : json(200, { ok: true, seq: feed().head() });
        }

        const kept = /^\/attachment\/([wh]_[a-z0-9]+)\/([^/]+)$/.exec(route);

        if (kept !== null) {
            if (request.method !== "GET") {
                return refuse(405, "method", "A stored file answers GET.");
            }

            const path = attachmentPath(kept[1], decodedSegment(kept[2]));
            return path === null ? refuse(404, "not-found", "No such stored file.") : storedFile(path);
        }

        const attachTo = /^\/attach\/([^/]+)$/.exec(route)?.[1];

        if (attachTo !== undefined) {
            if (request.method !== "POST") {
                return refuse(405, "method", "An attach is a POST.");
            }

            if (origin === null || request.headers.get(WORK_SURFACE_HEADER) !== WORK_SURFACE) {
                return refuse(
                    403,
                    "surface",
                    `A write needs this dashboard's origin and the header ${WORK_SURFACE_HEADER}: web.`
                );
            }

            return attachFile(request, decodedSegment(attachTo), url.searchParams.get("name") ?? "attachment", call);
        }

        const method = /^\/call\/([A-Za-z]+)$/.exec(route)?.[1];

        if (method === undefined) {
            return refuse(404, "not-found", `No route ${url.pathname}.`);
        }

        if (request.method !== "POST") {
            return refuse(405, "method", "A call is a POST.");
        }

        if (!isMethod(method)) {
            return refuse(400, "unknown-method", `No method ${method}.`);
        }

        const write = workMethods[method].effect !== "read";

        if (write && (origin === null || request.headers.get(WORK_SURFACE_HEADER) !== WORK_SURFACE)) {
            return refuse(
                403,
                "surface",
                `A write needs this dashboard's origin and the header ${WORK_SURFACE_HEADER}: web.`
            );
        }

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

        const body = bodySchema.safeParse(raw);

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
            atSurface: { project, surface: WORK_SURFACE },
        };
        // The raw params go on, so the method table's door warns about a key its schema drops (PARAM_IGNORED).
        return json(200, await call(method, body.data.params ?? {}, doorCall));
    };
}
