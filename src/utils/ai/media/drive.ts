import { existsSync, readFileSync } from "node:fs";
import type { JSONValue } from "@ai-sdk/provider";
import type { MediaQuote } from "@genesiscz/utils/ai/catalog/media/types";
import type { MediaFailure } from "@genesiscz/utils/ai/providers/plugin-types";
import type { SpokenWord } from "@genesiscz/utils/ai/types";
import { recordUsage } from "@genesiscz/utils/ai/usage";
import { dayFilePath, utcDayOf } from "@genesiscz/utils/ai/usage/paths";
import { logger } from "@genesiscz/utils/logger";
import { admitNow, isPermit, nextStep, type Permit, quoteOf, type Repeat, refusedStart, reserve } from "./gate";
import type { MediaOrder } from "./order";
import { chargeUnknown } from "./person";
import { keepFile, listOrders, readOrder, saveOrder, withOrder } from "./store";

/** What a maker brings: the file or its address. */
export interface Piece {
    data: { url: string } | { bytes: Uint8Array };
    mediaType: string;
    seconds: number | null;
    /** Only when the engine named the times. */
    words?: SpokenWord[];
    /** What the service says that it charged. */
    usd?: number | null;
    /** The same in its own unit. */
    credits?: number;
}

/** What a start answers. It names the order of the service or brings the bytes, so nothing that was paid hangs on an address. */
export type Started =
    | { is: "running"; operation: JSONValue }
    | { is: "landed"; piece: Piece & { data: { bytes: Uint8Array } } }
    | { is: "failed"; failure: MediaFailure }
    /** No clear answer came, so it may have been paid. */
    | { is: "unknown"; text: string };
export type Checked = { is: "running" } | { is: "landed"; piece: Piece } | { is: "failed"; failure: MediaFailure };

/** The three ways to make a part: videoMaker, imageMaker and speechMaker. A provider writes none of them. */
export interface Maker {
    /**
     * What has to be at the service before the paid request, as a picture at an address. It is free. The answer is saved
     * in the order first, so that the paid request of every process is the same one.
     */
    prepare?(order: MediaOrder): Promise<Pick<MediaOrder, "uploads"> | { failure: MediaFailure }>;
    /** 🛑 Sends the request that costs. It sends it once: no retry, and no abort. */
    start(permit: Permit): Promise<Started>;
    /** Asks how far it is. A question is free. */
    check?(order: MediaOrder, signal: AbortSignal): Promise<Checked>;
}

/** What is known about an order before a secret is read, and the way to its maker. */
export interface Made {
    repeat: Repeat;
    /** The operation of a lost start in the service's own list. Null is "not found", never "not there". */
    find?(order: MediaOrder): Promise<JSONValue | null>;
    /** Why this order must not start now: its model ended, or its account is another one. What runs already goes on. */
    problem?: string;
    /** The price of today. Absent: only the service names it, and the order has it. */
    quote?: MediaQuote;
    /** Reads the key of the account. */
    bind(): Promise<Maker>;
    dispose?(): void;
}

export interface DriveDeps {
    made(order: MediaOrder): Promise<Made>;
    /** Stops our wait. It never stops an order that was sent. */
    signal: AbortSignal;
    changed?(order: MediaOrder): void;
    checkEveryMs?: number;
    /** After "too many requests" without a time, and after a lost answer. */
    waitMs?: number;
    app: string;
    /** For the file of a result. */
    fetch?: typeof fetch;
}

const BUSY_MS = 60_000;
const LEAST_WAIT_MS = 1_000;
const CHECK_MS = 5_000;
const LOAD_MS = 10 * 60_000;
const LOST = "The answer of the service was lost, so it may have been paid.";
const OPEN: ReadonlySet<string> = new Set(["queued", "sending", "running"]);
const now = () => new Date().toISOString();
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
        };
        const timer = setTimeout(done, Math.max(0, ms));

        if (signal.aborted) {
            done();
        }

        signal.addEventListener("abort", done);
    });
}

async function bytesOf({ data }: Piece, deps: DriveDeps): Promise<Uint8Array | "gone"> {
    if ("bytes" in data) {
        return data.bytes;
    }

    const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(LOAD_MS)]);
    const answer = await (deps.fetch ?? fetch)(data.url, { signal });

    if ([403, 404, 410].includes(answer.status)) {
        return "gone";
    }

    if (!answer.ok) {
        throw new Error(`The result could not be loaded: HTTP ${answer.status}`);
    }

    return new Uint8Array(await answer.arrayBuffer());
}

function hasRow(id: string, at: Date): boolean {
    const path = dayFilePath(utcDayOf(at));
    return existsSync(path) && readFileSync(path, "utf8").includes(id);
}

const MADE = { speech: "voice", image: "picture", video: "movie" } as const;

/**
 * What the usage log says about an order beside its price. Its rows stay for good, so of a failure it keeps our own code
 * and never `why.text`, which can hold the answer of the service and with it a part of the key.
 * A ready order got its end when its result landed. A failed one that was found at its end may have got it from a person
 * who settled it later, so its time is not known.
 */
function metaOf(
    { id, scope, ask, quote, usedCredits, file, sentAt, endedAt, state, why }: MediaOrder,
    crashed: boolean
) {
    const words = ask.prompt.replace(/\s+/g, " ").trim();
    const credits = usedCredits ?? quote.credits;
    const isTimed = (!crashed || state === "ready") && sentAt !== null && endedAt !== null;
    return {
        kind: ask.kind,
        orderId: id,
        scope,
        use: MADE[ask.kind],
        run: id,
        about: `It makes a ${MADE[ask.kind]}: "${words.length > 80 ? `${words.slice(0, 80)}…` : words}".`,
        ...(ask.kind === "speech" ? { characters: ask.prompt.length } : {}),
        ...(ask.kind === "image" && file ? { images: 1 } : {}),
        ...(file?.seconds ? { seconds: file.seconds } : {}),
        ...(credits === null ? {} : { credits }),
        ...(isTimed ? { ms: Math.max(0, Date.parse(endedAt) - Date.parse(sentAt)) } : {}),
        ...(state === "failed" ? { failed: `The order failed: ${why?.code ?? "failed"}.` } : {}),
    };
}

/** One row in the usage log for what an account paid. This Mac pays nothing, so it gets no row and no "unpriced" event. */
async function book(order: MediaOrder, app: string, crashed: boolean): Promise<MediaOrder> {
    const { costs, cost, accountId, provider, model: modelId } = order;
    const at = new Date(order.endedAt ?? now());

    // A crash between the row and "booked" must not write a second row.
    if (costs !== "free" && !(crashed && hasRow(order.id, at))) {
        const paid = costs === "money" && cost ? { costUsd: cost.usd, costSource: cost.source } : {};
        const meta = metaOf(order, crashed);
        await recordUsage({ at, app, accountId, provider, modelId, inputTokens: 0, outputTokens: 0, ...paid, meta });
    }

    return saveOrder({ ...order, booked: true });
}

/** Sent, and it brought nothing. While nobody knows if it was paid, it waits for the person who settles it. */
const isLoss = (order: MediaOrder) =>
    order.state === "failed" && order.costs !== "free" && order.sentAt !== null && !chargeUnknown(order);

const toBook = (order: MediaOrder) =>
    !order.booked && (order.state === "ready" || (order.cost?.usd ?? 0) > 0 || isLoss(order));

async function landed(order: MediaOrder, piece: Piece, deps: DriveDeps): Promise<Partial<MediaOrder>> {
    const listed = order.costs === "money" ? { usd: order.quote.usd ?? 0, source: "catalog" as const } : null;
    const cost = typeof piece.usd === "number" ? { usd: piece.usd, source: "supplied" as const } : listed;
    const bytes = await bytesOf(piece, deps);

    if (bytes === "gone") {
        const why = { code: "gone", text: "The service does not have the result any more. It was paid." };
        return { state: "failed", cost, why, endedAt: now() };
    }

    const { mediaType, seconds, words } = piece;
    const file = { ...keepFile(bytes, mediaType), bytes: bytes.length, mediaType, seconds };
    return {
        state: "ready",
        file,
        words: words ?? null,
        cost,
        ...(piece.credits === undefined ? {} : { usedCredits: piece.credits }),
        why: null,
        endedAt: now(),
    };
}

/** The end of an order that failed. A charge that the service does not name stays held until a person looks. */
function failed(order: MediaOrder, { code, text, chargedUsd }: MediaFailure): Partial<MediaOrder> {
    const listed = { usd: order.quote.usd ?? 0, source: "catalog" as const };
    const charged = chargedUsd === "all" ? listed : { usd: chargedUsd ?? 0, source: "supplied" as const };
    const cost = chargedUsd === undefined ? null : charged;
    const silent = order.costs === "money" && cost === null && order.operation !== null;
    const said = silent ? `${text} The service did not say if it was paid.` : text;
    return { state: "failed", why: { code, text: said }, cost, endedAt: now() };
}

class Drive {
    #maker: Maker | undefined;

    constructor(
        private order: MediaOrder,
        private readonly made: Made,
        private readonly deps: DriveDeps
    ) {}

    private put(change: Partial<MediaOrder>): void {
        this.set(saveOrder({ ...this.order, ...change }));
    }

    private set(order: MediaOrder): void {
        this.order = order;
        this.deps.changed?.(order);
    }

    private async maker(): Promise<Maker> {
        this.#maker ??= await this.made.bind();
        return this.#maker;
    }

    async run(): Promise<MediaOrder> {
        const { deps, made } = this;

        while (!deps.signal.aborted) {
            const step = nextStep(this.order, made.repeat, new Date());

            if (step === "rest") {
                break;
            }

            if (step === "wait") {
                await pause(Date.parse(this.order.notBefore ?? "") - Date.now(), deps.signal);
            } else if (step === "unsure") {
                const { why } = this.order;
                this.put({ state: "unsure", why: why?.code === "unknown" ? why : { code: "unknown", text: LOST } });
            } else if (step === "start" || step === "start-again") {
                if (!(await this.start(step))) {
                    break;
                }
            } else {
                await this.ask(step);
            }
        }

        return this.order;
    }

    /** False: it did not start, and the reason stands in the order. */
    private async start(step: "start" | "start-again"): Promise<boolean> {
        const { made } = this;
        // The price of today goes with it, so the bill that is shown again is the new one.
        const quote = quoteOf(this.order, made.quote);
        const refused = (code: string, text: string) => {
            this.put({ quote, state: refusedStart(this.order.state), why: { code, text } });
            return false;
        };

        if (made.problem) {
            return refused("bad-ask", made.problem);
        }

        // A look before the key of the account is read: at a limit of 0 no secret is touched.
        const look = admitNow({ ...this.order, quote });

        if (!look.ok) {
            return refused(look.code, look.text);
        }

        let maker: Maker;

        try {
            maker = await this.maker();
        } catch (error) {
            return refused("auth", messageOf(error));
        }

        const isAgain = step === "start-again" && this.order.costs !== "free";
        const ready = await maker.prepare?.(this.order);

        if (ready && "failure" in ready) {
            this.put(await this.started({ is: "failed", failure: ready.failure }, isAgain));
            return true;
        }

        if (ready && ready.uploads !== this.order.uploads) {
            this.put(ready);
        }

        // The key of the vault can take a person minutes, and "Stop all" may have come meanwhile.
        if (this.deps.signal.aborted) {
            return false;
        }

        const permit = await reserve(this.order.id, { repeat: made.repeat, quote: made.quote });

        if (!isPermit(permit)) {
            this.set(permit);
            return false;
        }

        this.set(permit.order);
        const free = permit.order.costs === "free";
        // 🛑 THE ONE PLACE WHERE MONEY LEAVES. No signal goes with it: an answer that nobody waits for is a lost answer.
        // What a crash from here on means is decided by nextStep() in gate.ts.
        const answer = await maker.start(permit).catch((error): Started => {
            const text = messageOf(error);
            return free
                ? { is: "failed", failure: { code: "failed", text } }
                : { is: "unknown", text: `${LOST} ${text}` };
        });
        this.put(await this.started(answer, isAgain));
        return true;
    }

    /** `again`: an earlier answer to the same key was lost, so only a clear success says anything about the money. */
    private async started(answer: Started, again: boolean): Promise<Partial<MediaOrder>> {
        const { waitMs = BUSY_MS } = this.deps;

        if (answer.is === "running") {
            return { state: "running", operation: answer.operation, why: null };
        }

        if (answer.is === "landed") {
            return landed(this.order, answer.piece, this.deps);
        }

        if (answer.is === "unknown") {
            const why = { code: "unknown", text: answer.text };
            const notBefore = new Date(Date.now() + waitMs).toISOString();
            // Where the provider has a way back it stays "sending", as after a crash, and nextStep() takes that way.
            return this.made.repeat.how === "ask" ? { state: "unsure", why } : { why, notBefore };
        }

        const { code, text, retryAt } = answer.failure;

        if (code === "busy") {
            const at = Date.parse(retryAt ?? "");
            // Never at once: a wrong clock of the service must not turn into a storm of requests.
            const next = Number.isNaN(at) ? Date.now() + waitMs : Math.max(at, Date.now() + LEAST_WAIT_MS);
            const notBefore = new Date(next).toISOString();
            return { state: again ? "sending" : "queued", why: { code, text }, notBefore };
        }

        return again
            ? { state: "unsure", why: { code: "unknown", text: `${text} ${LOST}` } }
            : failed(this.order, answer.failure);
    }

    /** A question is free, and the job goes on without us: no fault here ends a paid order. */
    private async ask(step: "search" | "check"): Promise<void> {
        const { made, deps } = this;

        try {
            if (step === "search") {
                const operation = (await made.find?.(this.order)) ?? null;
                const why = { code: "unknown", text: `${LOST} The list of the service does not show it.` };
                this.put(operation === null ? { state: "unsure", why } : { state: "running", operation, why: null });
                return;
            }

            const answer = (await (await this.maker()).check?.(this.order, deps.signal)) ?? { is: "running" };

            if (answer.is === "landed") {
                this.put(await landed(this.order, answer.piece, deps));
                return;
            }

            // "Too many requests" answers the question and not the order.
            if (answer.is === "failed" && answer.failure.code !== "busy") {
                this.put(failed(this.order, answer.failure));
                return;
            }

            if (this.order.why) {
                this.put({ why: null });
            }
        } catch (error) {
            const why = { code: "failed", text: `It goes on, but asking for it failed: ${messageOf(error)}` };
            logger.debug({ error, id: this.order.id }, "media: a question for an open order failed");

            if (this.order.why?.text !== why.text && !deps.signal.aborted) {
                this.put({ why });
            }
        }

        await pause(deps.checkEveryMs ?? CHECK_MS, deps.signal);
    }
}

/**
 * Takes one order to its end, also one that a dead process left behind. Null: another process has it. It answers an
 * order that is not at its end when the gate refused it (the reason is in `why`) or when the signal stopped the wait.
 */
export function driveOrder(id: string, deps: DriveDeps): Promise<MediaOrder | null> {
    return withOrder(id, async () => {
        let order = readOrder(id);
        const crashed = !OPEN.has(order.state);

        if (!crashed) {
            const made = await deps.made(order);

            try {
                order = await new Drive(order, made, deps).run();
            } finally {
                made.dispose?.();
            }
        }

        return toBook(order) ? await book(order, deps.app, crashed) : order;
    });
}

/** A person stopped it before anything was sent, so it waits for him. */
const isStopped = ({ stoppedAt, state, costs }: MediaOrder) =>
    stoppedAt !== null && (state === "queued" || (state === "sending" && costs === "free"));

/** After a start or a wake: everything that is not at its end goes on, and what was not booked is booked. */
export const openOrders = (scope?: string): MediaOrder[] =>
    listOrders(scope).filter((order) => (OPEN.has(order.state) && !isStopped(order)) || toBook(order));
