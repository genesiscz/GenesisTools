import { setTimeout as rest } from "node:timers/promises";

/**
 * How much of the machine the local models of THIS process may take. Nothing is limited until a caller asks: the limit
 * belongs to the job (a long batch in the background), not to the model or the tool.
 */
export interface LoadLimit {
    /** Share of the time the model may work, 1 to 100. At 80 it rests 1 s after every 4 s of work. */
    maxLoad?: number;
    /** CPU threads of one model. */
    threads?: number;
}

let limit: LoadLimit = {};

export function setLoadLimit(next: LoadLimit): void {
    if (next.maxLoad !== undefined && !(next.maxLoad >= 1 && next.maxLoad <= 100)) {
        throw new RangeError(`The load limit is a percentage from 1 to 100, not ${next.maxLoad}`);
    }

    if (next.threads !== undefined && !(Number.isInteger(next.threads) && next.threads >= 1)) {
        throw new RangeError(`The number of threads is a whole number from 1, not ${next.threads}`);
    }

    limit = { ...next };
}

export function loadLimit(): Readonly<LoadLimit> {
    return limit;
}

/** The pause that brings `workedMs` of full load down to `maxLoad` percent of the time. */
export function restMs(workedMs: number, maxLoad: number | undefined): number {
    return maxLoad === undefined || maxLoad >= 100 ? 0 : Math.round((workedMs * (100 - maxLoad)) / maxLoad);
}

interface GeneratingModel {
    generate(...args: unknown[]): Promise<unknown>;
}

function generates(model: unknown): model is GeneratingModel {
    return model !== null && model !== undefined && typeof Reflect.get(Object(model), "generate") === "function";
}

/**
 * Lets the model rest after each piece of its input. A speech model calls `generate` once for half a minute of sound,
 * about a second of work on the GPU, so the pauses are short and the load is even.
 */
export function restBetweenPieces(model: unknown, pause: (ms: number) => Promise<unknown> = rest): void {
    if (!generates(model)) {
        return;
    }

    const generate = model.generate.bind(model);
    model.generate = async (...args) => {
        const startedAt = performance.now();
        const result = await generate(...args);
        const ms = restMs(performance.now() - startedAt, limit.maxLoad);

        if (ms > 0) {
            await pause(ms);
        }

        return result;
    };
}
