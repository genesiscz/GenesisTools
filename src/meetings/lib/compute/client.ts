import { untilAborted } from "@genesiscz/utils/async";
import { sha256Json } from "@genesiscz/utils/hash";
import { logger } from "@genesiscz/utils/logger";
import {
    type Compute,
    encode,
    errorSchema,
    type Failure,
    fail,
    type Job,
    kindLimits,
    limits,
    type Profile,
    parse,
    type Result,
    type Scope,
    type Status,
    statusSchema,
    submissionSchema,
    validateJob,
    validateResult,
} from "./contract";
import { boundedBody, codes } from "./exchange";
import type { OwnerContext, Pending, PendingStore } from "./pending";

interface Options {
    profile: Profile;
    context: OwnerContext;
    pending: PendingStore;
    authorize: () => string | undefined;
    isCurrent: () => boolean;
    exchange: (request: Request) => Promise<Response>;
    offline?: Compute;
    revoked?: AbortSignal;
    onCleanup?: (result: "confirmed" | "unconfirmed") => void;
}
class Refusal extends Error {
    constructor(readonly outcome: Failure) {
        super(outcome.fault);
    }
}
class DelegatedCompute implements Compute {
    constructor(private options: Options) {}
    async run(input: Job, scope: Scope): Promise<Result | Failure> {
        const { context, isCurrent, pending, profile } = this.options;
        if (
            !validateJob(input) ||
            input.submission.profile !== profile.id ||
            input.submission.spec.kind !== profile.kind
        ) {
            return fail("invalid");
        }
        if (!isCurrent()) {
            return fail("conflict");
        }
        if (scope.signal.aborted || this.options.revoked?.aborted) {
            return fail("cancelled");
        }
        const timeout = Math.min(kindLimits[profile.kind].lifetime, Math.ceil(scope.deadlineMs - Date.now()));
        if (!Number.isFinite(scope.deadlineMs) || !Number.isFinite(timeout) || timeout <= 0) {
            return fail("timeout");
        }
        const signals = [scope.signal, AbortSignal.timeout(timeout)];
        if (this.options.revoked) {
            signals.push(this.options.revoked);
        }
        const signal = AbortSignal.any(signals);
        const deadlineMs = Math.min(scope.deadlineMs, Date.now() + timeout);
        const submission = submissionSchema.parse(input.submission);
        const body = Uint8Array.from(input.body);
        try {
            return await pending.withJob({
                context,
                submission,
                signal,
                run: (state) =>
                    this.transfer({
                        job: { submission, body },
                        scope: { ...scope, signal, deadlineMs, caller: scope.signal },
                        state,
                    }),
            });
        } catch (error) {
            if (error instanceof Refusal) {
                return error.outcome;
            }
            const fault =
                scope.signal.aborted || this.options.revoked?.aborted
                    ? "cancelled"
                    : signal.aborted
                      ? "timeout"
                      : "unknown";
            // The error name only: a message can quote the job's content or the credential.
            logger.debug({ intent: submission.intent, fault, errorName: errorName(error) }, "compute transfer failed");
            return fail(fault);
        } finally {
            body.fill(0);
        }
    }
    private async transfer({
        job,
        scope,
        state,
    }: {
        job: Job;
        scope: Scope & { caller: AbortSignal };
        state: Pending;
    }): Promise<Result | Failure> {
        const { profile, exchange, authorize, isCurrent, offline } = this.options;
        const { submission, body } = job;
        const { signal } = scope;
        const credential = authorize();
        if (!credential) {
            state.retire();
            return fail("cancelled");
        }
        const requestHash = sha256Json(submission);
        const url = `https://compute.invalid/v1/jobs/${submission.intent}`;
        let last: Status | undefined;
        let reconciled = false;
        let cleanupRequested = false;
        let verified = false;
        const cleanup = async ({ expected }: { expected?: Status } = {}) => {
            if (cleanupRequested) {
                return;
            }
            cleanupRequested = true;
            const release = AbortSignal.timeout(
                verified ? Math.max(1, Math.min(2000, Math.ceil(scope.deadlineMs - Date.now()))) : 2000
            );
            let confirmed = false;
            try {
                const response = await untilAborted(
                    exchange(
                        new Request(url, {
                            method: "DELETE",
                            headers: { authorization: credential },
                            signal: release,
                            redirect: "error",
                        })
                    ),
                    release
                );
                if (
                    response.status === 200 &&
                    !response.redirected &&
                    !response.headers.has("content-encoding") &&
                    response.headers.get("content-type") === "application/json"
                ) {
                    const row = statusSchema.parse(parse(await boundedBody(response, limits.header, release)));
                    confirmed =
                        row.intent === submission.intent &&
                        row.requestHash === requestHash &&
                        (row.status.state === "done" || row.status.state === "stopped") &&
                        (expected ? Bun.deepEquals(row, expected) : row.seq >= (last?.seq ?? 0));
                } else {
                    void response.body?.cancel().catch(() => undefined);
                }
            } catch (error) {
                logger.debug({ intent: submission.intent, errorName: errorName(error) }, "compute cleanup failed");
                confirmed = false;
            }
            try {
                this.options.onCleanup?.(confirmed ? "confirmed" : "unconfirmed");
            } catch (error) {
                // A local observer cannot revoke a verified response.
                logger.debug(
                    { intent: submission.intent, errorName: errorName(error) },
                    "compute cleanup observer failed"
                );
            }
        };
        const check = () => {
            signal.throwIfAborted();
            if (Date.now() >= scope.deadlineMs) {
                throw new Refusal(fail("timeout"));
            }
            if (authorize() !== credential) {
                throw new Refusal(fail("cancelled"));
            }
            if (!isCurrent()) {
                throw new Refusal(fail("conflict"));
            }
        };
        const send = async (method: string, suffix: string, bytes?: Uint8Array) => {
            check();
            const headers = new Headers({ authorization: credential });
            if (bytes) {
                headers.set("content-type", suffix ? "application/octet-stream" : "application/json");
            }
            if (suffix === "/input") {
                headers.set("if-match", requestHash);
            }
            const request = new Request(url + suffix, {
                method,
                headers,
                body: bytes ? Uint8Array.from(bytes) : undefined,
                signal,
                redirect: "error",
            });
            const reply = await untilAborted(exchange(request), signal);
            if (signal.aborted || authorize() !== credential || !isCurrent() || Date.now() >= scope.deadlineMs) {
                void reply.body?.cancel().catch(() => undefined);
                check();
            }
            const validSuccess =
                method === "PUT"
                    ? suffix === "/input"
                        ? reply.status === 202
                        : reply.status === 201 || reply.status === 200
                    : reply.status === 200;
            if (reply.redirected || reply.headers.has("content-encoding") || (reply.ok && !validSuccess)) {
                void reply.body?.cancel().catch(() => undefined);
                throw new Refusal(fail("invalid"));
            }
            const data = await boundedBody(reply, limits.output, signal);
            check();
            const type = reply.headers.get("content-type");
            if (reply.ok && suffix === "/events" && type === "text/event-stream") {
                return new TextDecoder("utf-8", { fatal: true }).decode(data);
            }
            if (type !== "application/json") {
                throw new Refusal(fail("invalid"));
            }
            const value = parse(data);
            if (!reply.ok) {
                const error = errorSchema.safeParse(value).data;
                if (
                    !error ||
                    (codes[error.fault] !== reply.status && !(error.fault === "limit" && reply.status === 413))
                ) {
                    throw new Refusal(fail("invalid"));
                }
                throw new Refusal(error);
            }
            return value;
        };
        const readStatus = (value: unknown): Status => {
            const row = statusSchema.safeParse(value);
            if (
                !row.success ||
                row.data.requestHash !== requestHash ||
                row.data.intent !== submission.intent ||
                (last &&
                    (row.data.seq < last.seq ||
                        (row.data.seq === last.seq && !Bun.deepEquals(last, row.data)) ||
                        (row.data.seq > last.seq && (last.status.state === "done" || last.status.state === "stopped"))))
            ) {
                throw new Refusal(fail("invalid"));
            }
            if (row.data.expiresMs <= Date.now()) {
                throw new Refusal(fail("expired"));
            }
            if (!last || row.data.seq > last.seq) {
                scope.onProgress(row.data.seq);
                last = row.data;
                check();
            }
            return row.data;
        };
        const recover = async (error: unknown) => {
            if (error instanceof Refusal || signal.aborted || reconciled) {
                throw error;
            }
            reconciled = true;
            return readStatus(await send("GET", ""));
        };
        let row: Status;
        try {
            if (state.resumed) {
                // A restart never sends a second descriptor on an ambiguous delivery.
                try {
                    row = readStatus(await send("GET", ""));
                } catch (error) {
                    if (
                        state.phase !== "prepared" ||
                        !(error instanceof Refusal) ||
                        error.outcome.fault !== "missing" ||
                        Date.now() - submission.createdMs > 60000
                    ) {
                        throw error;
                    }
                    row = readStatus(await send("PUT", "", encode(submission)));
                }
            } else {
                try {
                    row = readStatus(await send("PUT", "", encode(submission)));
                } catch (error) {
                    if (error instanceof Refusal || signal.aborted) {
                        throw error;
                    }
                    try {
                        row = await recover(error);
                    } catch (second) {
                        check();
                        if (!offline || second instanceof Refusal) {
                            throw second;
                        }
                        state.retire();
                        const local = await untilAborted(offline.run(job, scope), signal);
                        check();
                        return "fault" in local
                            ? local
                            : (validateResult({ raw: local, submission, profile }) ?? fail("invalid"));
                    }
                }
            }
            if (row.status.state === "awaiting") {
                state.sent();
                try {
                    row = readStatus(await send("PUT", "/input", body));
                } catch (error) {
                    row = await recover(error);
                }
            }
            if (row.status.state === "queued" || row.status.state === "running") {
                try {
                    const events = await send("GET", "/events");
                    if (typeof events !== "string") {
                        throw new Refusal(fail("invalid"));
                    }
                    for (const part of events.trim().split("\n\n")) {
                        if (!part.startsWith("data: ")) {
                            throw new Refusal(fail("invalid"));
                        }
                        const snapshot = parse(new TextEncoder().encode(part.slice(6)));
                        const next = statusSchema.safeParse(snapshot);
                        // The identity is checked before a gap is reconciled, so a snapshot cannot hide the event.
                        if (
                            !next.success ||
                            next.data.intent !== submission.intent ||
                            next.data.requestHash !== requestHash
                        ) {
                            throw new Refusal(fail("invalid"));
                        }
                        if (next.data.expiresMs <= Date.now()) {
                            throw new Refusal(fail("expired"));
                        }
                        if (last && next.data.seq > last.seq + 1) {
                            // Coalescing is normal for slow readers. Fetch one authoritative snapshot.
                            row = readStatus(await send("GET", ""));
                            break;
                        }
                        row = readStatus(snapshot);
                    }
                } catch (error) {
                    row = await recover(error);
                }
            }
            if ((row.status.state === "queued" || row.status.state === "running") && !reconciled) {
                row = await recover(new Error("Stream ended before completion"));
            }
            if (row.status.state === "stopped") {
                state.retire();
                return fail(row.status.fault);
            }
            if (row.status.state !== "done") {
                return fail("unknown");
            }
            const raw = await send("GET", "/result");
            if (row.expiresMs <= Date.now()) {
                state.retire();
                await cleanup({ expected: row });
                return fail("expired");
            }
            const result = validateResult({ raw, submission, profile });
            if (!result || sha256Json(result) !== row.status.resultHash) {
                state.retire();
                await cleanup({ expected: row });
                return fail("invalid");
            }
            check();
            state.retire();
            verified = true;
            await cleanup({ expected: row });
            if (scope.caller.aborted || this.options.revoked?.aborted || authorize() !== credential) {
                return fail("cancelled");
            }
            if (signal.aborted || Date.now() >= scope.deadlineMs) {
                return fail("timeout");
            }
            return isCurrent() ? result : fail("conflict");
        } finally {
            if (
                !verified &&
                (signal.aborted || authorize() !== credential || !isCurrent() || Date.now() >= scope.deadlineMs)
            ) {
                state.retire();
                await cleanup();
                check();
            }
        }
    }
}
function errorName(error: unknown): string {
    return error instanceof Error ? error.name : typeof error;
}

export function delegatedCompute(options: Options): Compute {
    return new DelegatedCompute(options);
}
