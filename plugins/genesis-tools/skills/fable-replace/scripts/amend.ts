/**
 * fable-replace — ONE PART OF A REFUSED BATCH, CORRECTED. A batch is all or nothing, so one wrong needle holds back all the
 * others, and they cost their tokens again when the caller sends everything once more. A run that wrote nothing keeps its
 * input and names each failed part by its place in it, `[3].ops[1]`. `{ retry: <that file>, fix: { "[3].ops[1]": { find } } }`
 * changes only the keys it names there and runs the rest as it was.
 */

import { FableReplaceError } from "./internal";
import type { Op } from "./types";

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const refuse = (problem: string): never => {
    throw new FableReplaceError(`fix: ${problem}. Nothing was run.`, 2);
};

/** Where each op stands in the request it came from; an op that a planner made has no place. */
const places = new WeakMap<Op, string>();

export const rememberPlace = (op: Op, place: string): Op => {
    places.set(op, place);
    return op;
};

export const placeInRequest = (op: Op): string | undefined => places.get(op);

/** `[3].ops[1]`, `[3]`, `3.1` or `3`. */
const readPlace = (text: string): { item: number; op?: number } => {
    const [, item, op] = /^\[?(\d+)\]?(?:(?:\.ops)?[.[](\d+)\]?)?$/.exec(text.trim()) ?? [];
    return item === undefined
        ? refuse(`"${text}" is no place of the request; write "[3].ops[1]" or "[3]", as missed names it`)
        : { item: Number(item), ...(op === undefined ? {} : { op: Number(op) }) };
};

const merged = (target: unknown, change: JsonObject, place: string): JsonObject => {
    if (!isObject(target)) {
        return refuse(`the request has nothing at ${place}`);
    }

    const next: JsonObject = { ...target };
    for (const [key, value] of Object.entries(change)) {
        if (value === null) {
            delete next[key];
        } else {
            next[key] = value;
        }
    }

    return next;
};

/** The request with the named parts changed: an object sets its keys, null for a key drops it, null for a place drops it. */
export const amend = (request: unknown, fix: unknown): unknown => {
    if (!isObject(fix) || Object.keys(fix).length === 0) {
        return refuse('it takes { "<place>": { <the keys that change> } }, or null for a place that goes');
    }

    const items: unknown[] = Array.isArray(request) ? [...request] : [request];
    const dropped: { item: number; op?: number }[] = [];
    for (const [place, change] of Object.entries(fix)) {
        const { item, op } = readPlace(place);
        if (items[item] === undefined) {
            refuse(`the request has ${items.length} item(s), so none at ${place}`);
        }

        if (change !== null && !isObject(change)) {
            refuse(`${place} takes an object of keys, or null`);
        }

        if (change === null) {
            const target = items[item];
            if (op !== undefined && !(isObject(target) && Array.isArray(target.ops) && target.ops[op] !== undefined)) {
                refuse(`the request has nothing at ${place}`);
            }

            dropped.push({ item, op });
            continue;
        }

        const current = items[item];
        if (op === undefined) {
            items[item] = merged(current, change as JsonObject, place);
            continue;
        }

        const ops =
            isObject(current) && Array.isArray(current.ops)
                ? [...current.ops]
                : refuse(`the item [${item}] has no ops`);
        ops[op] = merged(ops[op], change as JsonObject, place);
        items[item] = { ...(current as JsonObject), ops };
    }

    for (const { item, op } of dropped) {
        const current = items[item];
        if (op === undefined) {
            items[item] = undefined;
        } else if (isObject(current) && Array.isArray(current.ops)) {
            items[item] = { ...current, ops: current.ops.map((one, index) => (index === op ? undefined : one)) };
        }
    }

    // Dropped last, so every place in `fix` counts as the refusal counted it.
    return items
        .filter((item) => item !== undefined)
        .map((item) =>
            isObject(item) && Array.isArray(item.ops)
                ? { ...item, ops: item.ops.filter((one) => one !== undefined) }
                : item
        );
};
