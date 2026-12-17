import { withTimeout } from "@genesiscz/utils/async";
import { sha256Json } from "@genesiscz/utils/hash";
import {
    type Compute,
    encode,
    errorSchema,
    type Failure,
    fail,
    type Job,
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
import { boundedBody } from "./exchange";
import type { OwnerContext, Pending, PendingStore } from "./pending";

interface Options {
    profile: Profile;
    context: OwnerContext;
    pending: PendingStore;
    authorize: () => string | undefined;
    isCurrent: () => boolean;
    exchange: (request: Request) => Promise<Response>;
    offline?: Compute;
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
        if (scope.signal.aborted) {
            return fail("cancelled");
        }
        const timeout = Math.min(limits.lifetime, Math.ceil(scope.deadlineMs - Date.now()));
        if (!Number.isFinite(timeout) || timeout <= 0) {
            return fail("timeout");
        }
        const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(timeout)]);
        const submission = submissionSchema.parse(input.submission);
        const body = Uint8Array.from(input.body);
        try {
            return await pending.withJob({
                context,
                submission,
                signal,
                run: (state) => this.transfer({ submission, body }, { ...scope, signal }, state),
            });
        } catch (error) {
            if (error instanceof Refusal) {
                return error.outcome;
            }
            return fail(scope.signal.aborted ? "cancelled" : signal.aborted ? "timeout" : "unknown");
        } finally {
            body.fill(0);
        }
    }
    private async transfer(job: Job, scope: Scope, state: Pending): Promise<Result | Failure> {
        const { profile, exchange, authorize, isCurrent, offline } = this.options;
        const { submission, body } = job;
        const { signal } = scope;
        const credential = authorize();
        if (!credential) {
            return fail("cancelled");
        }
        const requestHash = sha256Json(submission);
        const url = `https://compute.invalid/v1/jobs/${submission.intent}`;
        let last = -1;
        const check = () => {
            signal.throwIfAborted();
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
            const reply = await withTimeout(
                exchange(request),
                Math.max(1, Math.min(limits.lifetime, scope.deadlineMs - Date.now()))
            );
            check();
            if (reply.redirected || reply.headers.has("content-encoding")) {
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
                throw new Refusal(errorSchema.safeParse(value).data ?? fail("failed"));
            }
            return value;
        };
        const readStatus = (value: unknown): Status => {
            const row = statusSchema.safeParse(value);
            if (
                !row.success ||
                row.data.requestHash !== requestHash ||
                row.data.intent !== submission.intent ||
                row.data.seq < last ||
                row.data.expiresMs <= Date.now()
            ) {
                throw new Refusal(fail("invalid"));
            }
            if (row.data.seq > last) {
                scope.onProgress(row.data.seq);
                last = row.data.seq;
            }
            return row.data;
        };
        const recover = async (error: unknown) => {
            if (error instanceof Refusal || signal.aborted) {
                throw error;
            }
            return readStatus(await send("GET", ""));
        };
        let row: Status;
        try {
            if (state.phase === "sent") {
                row = readStatus(await send("GET", ""));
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
                        const local = await offline.run(job, scope);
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
                        row = readStatus(parse(new TextEncoder().encode(part.slice(6))));
                    }
                } catch (error) {
                    row = await recover(error);
                }
            }
            if (row.status.state === "stopped") {
                state.retire();
                return fail(row.status.fault);
            }
            if (row.status.state !== "done") {
                return fail("unknown");
            }
            const raw = await send("GET", "/result");
            const result = validateResult({ raw, submission, profile });
            if (!result || sha256Json(result) !== row.status.resultHash) {
                state.retire();
                return fail("invalid");
            }
            check();
            state.retire();
            await send("DELETE", "");
            check();
            return result;
        } finally {
            if (signal.aborted || authorize() !== credential || !isCurrent()) {
                state.retire();
                // A cleanup attempt can only release the admitted job. It never uploads a body.
                try {
                    await withTimeout(
                        exchange(
                            new Request(url, {
                                method: "DELETE",
                                headers: { authorization: credential },
                                signal: AbortSignal.timeout(2000),
                            })
                        ),
                        2000
                    );
                } catch {
                    /* Host expiry remains the upper bound. */
                }
            }
        }
    }
}
export function delegatedCompute(options: Options): Compute {
    return new DelegatedCompute(options);
}
