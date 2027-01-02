import { aiGpuSetupCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { logger } from "@genesiscz/utils/logger";
import { type GpuAccount, gpuAccount, gpuCompanyOf } from "./account";
import { type DeploymentFile, isAwake, monthUsd, readDeployment, updateDeployment } from "./deployments";
import { GPU_MODELS, type GpuModelId } from "./models";
import { chargeAwake, requestMostUsd, usualStartSec, usualWakeUsd, wakeMostUsd } from "./money";
import { billAt } from "./place";
import type { GpuCompany, GpuModel } from "./types";
import { bookGpu } from "./usage";

const POLL_MS = 2000;
const HEALTH_TIMEOUT_MS = 30_000;
/** A lost network must not look like a start that failed. */
const NETWORK_ERRORS_BEFORE_GIVING_UP = 5;

export type GpuNotReadyCode = "not-set-up" | "asleep" | "limit" | "broken";

export class GpuNotReady extends Error {
    constructor(
        readonly code: GpuNotReadyCode,
        message: string,
        readonly wake: { sec: number; usd: number } | null = null
    ) {
        super(message);
        this.name = "GpuNotReady";
    }
}

export interface GpuSite {
    fetch(path: string, init?: RequestInit): Promise<Response>;
}

export interface GpuOrder {
    model: GpuModelId;
    whenAsleep: "refuse" | "wake";
    signal?: AbortSignal;
    progress?(share: number | null, words: string): void;
    /** The tool that spends, for the usage log. */
    app?: string;
}

export interface GpuDoor {
    account(accountId: string, model: GpuModelId): Promise<GpuAccount>;
    /** Without the key: only for the price in the words of a sleeping GPU. */
    company(accountId: string): Promise<GpuCompany | null>;
    fetch(url: string, init?: RequestInit): Promise<Response>;
    now(): Date;
    sleep(ms: number): Promise<void>;
}

const LIVE: GpuDoor = {
    account: gpuAccount,
    company: gpuCompanyOf,
    fetch: (url, init) => fetch(url, init),
    now: () => new Date(),
    sleep: (ms) => Bun.sleep(ms),
};

const notSetUp = (model: GpuModel): string =>
    `${model.title} has no rented GPU on this Mac. Set one up with "${aiGpuSetupCommand(model.id)}".`;

function overLimit(file: DeploymentFile, spent: number, add: number): GpuNotReady {
    return new GpuNotReady(
        "limit",
        `The rented GPU stops at the limit of this month. $${spent.toFixed(2)} are used, up to $${add.toFixed(2)} more could ` +
            `be used, and the limit is $${file.monthLimitUsd.toFixed(2)}.`
    );
}

interface Rental {
    order: GpuOrder;
    door: GpuDoor;
    model: GpuModel;
    account: GpuAccount;
    usdPerSec: number;
}

/** The only way to a running GPU. With "refuse" a sleeping one is never touched, because any request wakes it. */
export async function openGpu(order: GpuOrder, door: GpuDoor = LIVE): Promise<GpuSite> {
    const model = GPU_MODELS[order.model];
    const file = readDeployment(order.model);

    if (!file) {
        throw new GpuNotReady("not-set-up", notSetUp(model));
    }

    const awake = isAwake(file, door.now());
    let account: GpuAccount;

    if (!awake && order.whenAsleep === "refuse") {
        throw new GpuNotReady("asleep", "The rented GPU sleeps.", await wakeEstimate(file, model, door));
    }

    try {
        account = await door.account(file.accountId, order.model);
    } catch (error) {
        throw new GpuNotReady("broken", error instanceof Error ? error.message : String(error));
    }

    const rental: Rental = { order, door, model, account, usdPerSec: account.company.usdPerSec(model.machine) };

    if (!awake) {
        await wake(rental, file);
    }

    return { fetch: (path, init) => request(rental, path, init) };
}

/** What a wake costs, for a person. No request is made and no key is read. */
async function wakeEstimate(file: DeploymentFile, model: GpuModel, door: Pick<GpuDoor, "company">) {
    try {
        const company = await door.company(file.accountId);
        return company
            ? { sec: usualStartSec(file, model), usd: usualWakeUsd(file, model, company.usdPerSec(model.machine)) }
            : null;
    } catch (error) {
        logger.debug({ error }, "[gpu] no price of a wake: the account cannot be read");
        return null;
    }
}

/** Why a message cannot reach the GPU without a wake, or null when it can. Nothing is asked of any server. */
export async function gpuWaitsFor(modelId: GpuModelId, door: GpuDoor = LIVE): Promise<GpuNotReady | null> {
    const model = GPU_MODELS[modelId];
    const file = readDeployment(modelId);

    if (!file) {
        return new GpuNotReady("not-set-up", notSetUp(model));
    }

    return isAwake(file, door.now())
        ? null
        : new GpuNotReady("asleep", "The rented GPU sleeps.", await wakeEstimate(file, model, door));
}

async function wake(rental: Rental, before: DeploymentFile): Promise<void> {
    const { order, door, model, account, usdPerSec } = rental;
    const bill = await billAt(account.company, order.model, before.place);
    const now = door.now();
    const spent = Math.max(monthUsd(before, now), bill ?? 0);
    const most = wakeMostUsd(model, before.idleSec, usdPerSec);

    if (spent + most > before.monthLimitUsd) {
        throw overLimit(before, spent, most);
    }

    // The bill is ahead of the own count when another Mac used the GPU.
    await updateDeployment(order.model, (file) => ({
        ...file,
        month: { id: now.toISOString().slice(0, 7), usd: Math.max(monthUsd(file, now), spent) },
    }));

    const began = door.now();
    const usual = usualStartSec(before, model);
    let failure: string | null = null;
    let lostNetwork = 0;

    for (;;) {
        // A stop ends the wait, and the start that was asked for is still counted below.
        if (order.signal?.aborted) {
            failure = "the start was stopped";
            break;
        }

        const elapsed = (door.now().getTime() - began.getTime()) / 1000;

        if (elapsed > model.startSec.most) {
            failure = `it did not answer within ${model.startSec.most} s`;
            break;
        }

        order.progress?.(
            Math.min(0.95, elapsed / usual),
            `The GPU starts: ${Math.round(elapsed)} s of about ${Math.round(usual)} s`
        );

        try {
            const response = await door.fetch(`${before.url}/health`, {
                headers: account.company.headers(account.login),
                signal: order.signal
                    ? AbortSignal.any([order.signal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)])
                    : AbortSignal.timeout(HEALTH_TIMEOUT_MS),
            });
            await response.arrayBuffer();

            if (response.ok) {
                break;
            }

            lostNetwork = 0;

            // 503: no container is ready yet. Anything else will not become better by waiting.
            if (response.status !== 503) {
                failure = `${account.company.title} answered ${response.status}`;
                break;
            }
        } catch (error) {
            if (order.signal?.aborted) {
                continue;
            }

            lostNetwork += 1;
            logger.debug({ error }, "[gpu] the health of the GPU cannot be asked");

            if (lostNetwork >= NETWORK_ERRORS_BEFORE_GIVING_UP) {
                failure = "the network did not answer";
                break;
            }
        }

        await door.sleep(POLL_MS);
    }

    const ended = door.now();
    const seconds = (ended.getTime() - began.getTime()) / 1000;
    let usd = 0;
    await updateDeployment(order.model, (file) => {
        const charge = chargeAwake({ file, from: began, to: ended, usdPerSec });
        usd = charge.usd;

        return {
            ...file,
            month: charge.month,
            awake: failure ? null : { since: began.toISOString(), lastUse: ended.toISOString() },
            startsSec: failure ? file.startsSec : [...file.startsSec, Math.round(seconds)].slice(-5),
        };
    });
    await bookGpu({
        app: order.app,
        account: account.id,
        company: account.company.id,
        model: order.model,
        use: "wake",
        seconds,
        usd,
        failed: failure ?? undefined,
    });

    order.signal?.throwIfAborted();

    if (failure) {
        throw new GpuNotReady("broken", `The rented GPU did not start: ${failure}. It is not tried again by itself.`);
    }

    order.progress?.(1, `The GPU is awake after ${Math.round(seconds)} s`);
}

async function request(rental: Rental, path: string, init: RequestInit = {}): Promise<Response> {
    const { order, door, model, account, usdPerSec } = rental;
    const file = readDeployment(order.model);

    if (!file) {
        throw new GpuNotReady("not-set-up", notSetUp(model));
    }

    const from = door.now();
    const spent = monthUsd(file, from);
    const most = requestMostUsd(model, file.idleSec, usdPerSec);

    if (spent + most > file.monthLimitUsd) {
        throw overLimit(file, spent, most);
    }

    const headers = new Headers(init.headers);

    for (const [name, value] of Object.entries(account.company.headers(account.login))) {
        headers.set(name, value);
    }

    let status: number | null = null;

    try {
        const response = await door.fetch(`${file.url}${path}`, { ...init, headers });
        status = response.status;

        if (status === 503) {
            throw new GpuNotReady("asleep", "The rented GPU went to sleep.", {
                sec: usualStartSec(file, model),
                usd: usualWakeUsd(file, model, usdPerSec),
            });
        }

        return response;
    } finally {
        await settle(rental, { from, slept: status === 503 });
    }
}

/** Counts one request, also a failed one, because the GPU may have worked for it. */
async function settle(rental: Rental, { from, slept }: { from: Date; slept: boolean }): Promise<void> {
    const { order, door, model, account, usdPerSec } = rental;
    const to = door.now();
    let usd = 0;
    await updateDeployment(order.model, (file) => {
        // A request to a sleeping GPU started one, which is paid until it sleeps again.
        if (slept) {
            usd = usualWakeUsd(file, model, usdPerSec);
            return { ...file, awake: null, month: { id: to.toISOString().slice(0, 7), usd: monthUsd(file, to) + usd } };
        }

        const charge = chargeAwake({ file, from, to, usdPerSec });
        usd = charge.usd;

        return {
            ...file,
            month: charge.month,
            awake: { since: file.awake?.since ?? from.toISOString(), lastUse: to.toISOString() },
        };
    });
    await bookGpu({
        app: order.app,
        account: account.id,
        company: account.company.id,
        model: order.model,
        use: "speech",
        seconds: (to.getTime() - from.getTime()) / 1000,
        usd,
        failed: slept ? "the GPU slept" : undefined,
    });
}

export function sleepsByItself(idleSec: number): string {
    return `It sleeps by itself ${idleSec} s after the last sentence.`;
}
