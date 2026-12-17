import { createHmac } from "node:crypto";
import { encode, type Fault, fail, intent, limits, parse, type Submission, submissionSchema } from "./contract";
import type { ComputeHost } from "./jobs";
import { type Outcome, type Receipt, terminal } from "./ledger";

export interface Principal {
    tenant: string;
    subject: string;
    project: string;
    grants: readonly Submission["spec"]["kind"][];
}
interface Options {
    host: ComputeHost;
    secret: Uint8Array;
    authenticate: (credential: string) => Principal | undefined;
}
const headers = { "content-type": "application/json", "cache-control": "no-store" };
function response(value: unknown, status = 200) {
    return new Response(encode(value), { headers, status });
}
const codes = {
    invalid: 400,
    unauthenticated: 401,
    missing: 404,
    conflict: 409,
    expired: 410,
    limit: 429,
    unavailable: 503,
    unknown: 500,
    failed: 500,
    cancelled: 409,
    timeout: 410,
} satisfies Record<Fault, number>;
function error(fault: Fault, status: number = codes[fault]) {
    return response(fail(fault), status);
}
function statusOf({ v, intent, seq, requestHash, expiresMs, status }: Receipt) {
    return { v, intent, seq, requestHash, expiresMs, status };
}
function respond(row: Outcome, status = 200) {
    return "fault" in row ? error(row.fault) : response(statusOf(row), status);
}
export async function boundedBody(message: Request | Response, max: number, signal: AbortSignal) {
    const size = message.headers.get("content-length");
    if (size && (!/^\d+$/.test(size) || Number(size) > max)) {
        throw new RangeError();
    }
    const reader = message.body?.getReader();
    if (!reader) {
        throw new Error("Missing body");
    }
    const bytes = new Uint8Array(max);
    let used = 0;
    const cancel = () => {
        void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
        while (true) {
            signal.throwIfAborted();
            const { value, done } = await reader.read();
            signal.throwIfAborted();
            if (done) {
                break;
            }
            if (value.length > max - used) {
                throw new RangeError();
            }
            bytes.set(value, used);
            used += value.length;
        }
        if (size && used !== Number(size)) {
            throw new Error("Short body");
        }
        return bytes.subarray(0, used);
    } catch (e) {
        bytes.fill(0);
        cancel();
        throw e;
    } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
    }
}

/** In-memory request adapter. No listener, cookie, caller-supplied principal or inference URL. */
export class ComputeExchange {
    readonly #uploads = new Map<string, number>();
    readonly #requests = new Map<string, { until: number; count: number }>();
    constructor(private options: Options) {
        if (options.secret.length < 32) {
            throw new Error("Short owner key");
        }
    }
    private owner(p: Principal) {
        return createHmac("sha256", this.options.secret)
            .update(encode([p.tenant, p.subject, p.project]))
            .digest("hex");
    }
    private allow(owner: string) {
        const now = Date.now();
        for (const [id, bucket] of this.#requests) {
            if (bucket.until <= now) {
                this.#requests.delete(id);
            }
        }
        const old = this.#requests.get(owner);
        if (old) {
            return ++old.count <= 60;
        }
        if (this.#requests.size >= 128) {
            return false;
        }
        this.#requests.set(owner, { until: now + 60000, count: 1 });
        return true;
    }
    async handle(request: Request): Promise<Response> {
        const { host, authenticate } = this.options;
        const credential = request.headers.get("authorization") ?? "";
        const principal = authenticate(credential);
        if (!principal) {
            return error("unauthenticated");
        }
        const owner = this.owner(principal);
        if (!this.allow(owner)) {
            return error("limit");
        }
        const authorized = (op: Receipt["operation"]) => {
            const live = authenticate(credential);
            return !!live && this.owner(live) === owner && live.grants.includes(op);
        };
        const url = new URL(request.url);
        const match = /^\/v1\/jobs\/([^/]+)(?:\/(input|events|result))?$/.exec(url.pathname);
        if (
            url.origin !== "https://compute.invalid" ||
            url.search ||
            url.hash ||
            !match ||
            !intent.safeParse(match[1]).success ||
            request.headers.has("content-encoding") ||
            request.headers.has("transfer-encoding") ||
            encode([...request.headers]).length > limits.header
        ) {
            return error("invalid");
        }
        const id = match[1]!;
        const endpoint = match[2];
        const { method } = request;
        const media = request.headers.get("content-type");
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
        let body: Uint8Array | undefined;
        try {
            if (method === "PUT" && !endpoint) {
                if (media !== "application/json") {
                    return error("invalid");
                }
                body = await boundedBody(request, limits.header, signal);
                const parsed = submissionSchema.safeParse(parse(body));
                if (!parsed.success || parsed.data.intent !== id) {
                    return error("invalid");
                }
                const job = parsed.data;
                if (!authorized(job.spec.kind)) {
                    return error("missing");
                }
                const prior = host.read(owner, id);
                return respond(
                    host.submit(owner, job, () => authorized(job.spec.kind)),
                    "fault" in prior ? 201 : 200
                );
            }
            const row = host.read(owner, id);
            if ("fault" in row || !authorized(row.operation)) {
                return error("missing");
            }
            if (method === "PUT" && endpoint === "input") {
                if (media !== "application/octet-stream") {
                    return error("invalid");
                }
                const key = owner + id;
                if (
                    row.status.state !== "awaiting" ||
                    this.#uploads.has(key) ||
                    request.headers.get("if-match") !== row.requestHash
                ) {
                    return error("conflict");
                }
                const descriptor = host.descriptor(owner, id);
                if (!descriptor) {
                    return error("expired");
                }
                const reserved = [...this.#uploads.values()].reduce((a, b) => a + b, host.bufferedBytes);
                if (reserved + descriptor.bytes > 8 * 1024 * 1024 || this.#uploads.size >= 4) {
                    return error("limit");
                }
                this.#uploads.set(key, descriptor.bytes);
                try {
                    body = await boundedBody(request, descriptor.bytes, signal);
                    if (!authorized(row.operation)) {
                        return error("missing");
                    }
                    return respond(host.accept(owner, { submission: descriptor, body }), 202);
                } finally {
                    this.#uploads.delete(key);
                }
            }
            if (request.body) {
                return error("invalid");
            }
            if (method === "DELETE" && !endpoint) {
                return respond(host.cancel(owner, id));
            }
            if (method !== "GET") {
                return error("invalid");
            }
            if (!endpoint) {
                return respond(row);
            }
            if (endpoint === "result") {
                const result = host.result(owner, id);
                return "fault" in result ? error(result.fault) : response(result);
            }
            if (endpoint === "events") {
                return this.events(row, () => authorized(row.operation), request.signal);
            }
            return error("invalid");
        } catch (e) {
            return e instanceof RangeError ? error("limit", 413) : error("invalid");
        } finally {
            body?.fill(0);
        }
    }
    private events(initial: Receipt, authorized: () => boolean, signal: AbortSignal) {
        let pending: Receipt | undefined = initial;
        let stream: ReadableStreamDefaultController<Uint8Array>;
        let done = false;
        const cleanup = () => {
            if (!done) {
                done = true;
                unsubscribe?.();
                signal.removeEventListener("abort", close);
            }
        };
        const close = () => {
            if (!done) {
                cleanup();
                stream.close();
            }
        };
        const pump = () => {
            if (done || !pending || (stream.desiredSize ?? 0) <= 0) {
                return;
            }
            if (!authorized() || signal.aborted) {
                close();
                return;
            }
            const row = pending;
            pending = undefined;
            stream.enqueue(new TextEncoder().encode(`data: ${new TextDecoder().decode(encode(statusOf(row)))}\n\n`));
            if (terminal(row)) {
                close();
            }
        };
        const unsubscribe = this.options.host.subscribe(initial.owner, initial.intent, (row) => {
            pending = row;
            pump();
        });
        if (!unsubscribe) {
            return error("limit");
        }
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                stream = controller;
                signal.addEventListener("abort", close, { once: true });
                pump();
            },
            pull: pump,
            cancel: cleanup,
        });
        return new Response(body, { headers: { "cache-control": "no-store", "content-type": "text/event-stream" } });
    }
}
export function handleCompute(request: Request, exchange: ComputeExchange) {
    return exchange.handle(request);
}
