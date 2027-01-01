import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import type { Clip } from "../clip";
import type { Actor } from "../decision";
import { changeJsonFile, readJsonFile } from "../json-file";
import { clipsDir } from "../paths";
import { plainError } from "../plain-error";
import { type Take, type TakeItem, type TakeWant, takeSchema } from "./types";

/** How many takes the list answers, the newest first. */
const MOST_LISTED = 8;

const takesDir = () => clipsDir("browse", "takes");
const takePath = (id: string) => join(takesDir(), `${id}.json`);

export function readTake(id: string): Take | undefined {
    return /^[a-z0-9-]+$/u.test(id) ? readJsonFile(takePath(id), takeSchema) : undefined;
}

export function changeTake(id: string, change: (now: Take) => Take): Take {
    return changeJsonFile(takePath(id), takeSchema, (now) => {
        if (!now) {
            throw new Error(`No take ${id}`);
        }

        return change(now);
    });
}

export interface WantedItem {
    url: string;
    title: string;
    fromSec?: number;
    toSec?: number;
}

export function createTake(
    wanted: { want: TakeWant; title?: string; format: string; items: readonly WantedItem[] },
    { now = new Date(), random = () => Math.random().toString(36).slice(2, 6) } = {}
): Take {
    const id = `${now.toISOString().replace(/\D/gu, "").slice(0, 14)}-${random()}`;
    return changeJsonFile(takePath(id), takeSchema, () => ({
        version: 1 as const,
        id,
        createdAt: now.toISOString(),
        want: wanted.want,
        title: wanted.title ?? null,
        format: wanted.format,
        video: null,
        items: wanted.items.map((item, at) => ({
            key: `i${at + 1}`,
            url: item.url,
            title: item.title,
            fromSec: item.fromSec ?? null,
            toSec: item.toSec ?? null,
            state: "waiting" as const,
            clipId: null,
            error: null,
        })),
    }));
}

export function listTakes(): Take[] {
    const dir = takesDir();
    const names = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
    return names
        .sort((a, b) => b.localeCompare(a))
        .slice(0, MOST_LISTED)
        .flatMap((name) => {
            try {
                return readTake(name.slice(0, -5)) ?? [];
            } catch (error) {
                logger.warn({ error, name }, "[clips] a take does not read");
                return [];
            }
        });
}

/** What a take does with one item and with the clips that came of them. The service gives it, a test stands in. */
export interface TakeDeps {
    addClip(url: string, context: { by: Actor; signal: AbortSignal }): Promise<Clip>;
    cutPart(
        url: string,
        range: { fromSec: number; toSec: number },
        context: { by: Actor; signal: AbortSignal }
    ): Promise<Clip>;
    /** Every step that a new clip gets (scan, ideas, titles). */
    prepare(clip: Clip, by: Actor): void;
    startVideo(clipIds: string[], options: { title: string | null; format: string }): Promise<string>;
    /** `before` is the clip in front of which they go; null, or one that is no longer in the video, means the end. */
    addToVideo(video: string, clipIds: string[], before: string | null): Promise<void>;
    changed(): void;
}

const setItem = (id: string, key: string, patch: Partial<TakeItem>) =>
    changeTake(id, (take) => ({
        ...take,
        items: take.items.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    }));

/**
 * One job with many parts: each is loaded one after the other, one that fails says why and the others go on. `keys`
 * runs only those again. A full video is made of the clips that came, in the order of the list.
 */
export async function runTake({
    id,
    keys,
    by,
    signal,
    deps,
    progress,
}: {
    id: string;
    keys?: readonly string[];
    by: Actor;
    signal: AbortSignal;
    deps: TakeDeps;
    progress: (share: number | null, say: string) => void;
}): Promise<{ done: number; failed: number }> {
    const take = readTake(id);

    if (!take) {
        throw new Error(`No take ${id}`);
    }

    const turn = take.items.filter((item) => (keys ? keys.includes(item.key) : item.state !== "done"));
    const came: string[] = [];
    let failed = 0;

    for (const [at, item] of turn.entries()) {
        signal.throwIfAborted();

        // Loaded before, and only the video did not take it: it is not loaded again.
        if (item.state === "failed" && item.clipId) {
            setItem(id, item.key, { state: "done", error: null });
            came.push(item.clipId);
            deps.changed();
            continue;
        }

        progress(at / turn.length, `${at + 1} of ${turn.length}: ${item.title}`);
        setItem(id, item.key, { state: "loading", error: null });
        deps.changed();

        try {
            const clip =
                item.fromSec !== null && item.toSec !== null
                    ? await deps.cutPart(item.url, { fromSec: item.fromSec, toSec: item.toSec }, { by, signal })
                    : await deps.addClip(item.url, { by, signal });
            deps.prepare(clip, by);
            setItem(id, item.key, { state: "done", clipId: clip.id });
            came.push(clip.id);
        } catch (error) {
            if (signal.aborted) {
                setItem(id, item.key, { state: "waiting" });
                deps.changed();
                throw error;
            }

            failed++;
            logger.warn({ error, url: item.url }, "[clips] one part of a take failed");
            setItem(id, item.key, { state: "failed", error: plainError(error, "This one could not be taken.").say });
        }

        deps.changed();
    }

    // The video that did not start last time has all of its clips already, so this run loads nothing and makes it.
    const now = readTake(id);
    const waits = now && !now.video && now.items.some((item) => item.state === "done" && item.clipId);

    if (take.want === "video" && (came.length > 0 || waits)) {
        await makeVideo({ id, came, deps });
    }

    if (came.length === 0 && failed > 0) {
        throw new Error("None of them could be taken. Each one says why.");
    }

    return { done: came.length, failed };
}

async function makeVideo({ id, came, deps }: { id: string; came: string[]; deps: TakeDeps }): Promise<void> {
    const take = readTake(id);

    if (!take) {
        return;
    }

    if (take.video) {
        // Each goes in front of the next clip of the list that the video has, so the order stays the one of the list.
        const comes = new Set(came);
        const places = new Map<string | null, string[]>();
        let next: string | null = null;

        for (const { clipId, state } of take.items.toReversed()) {
            if (clipId && comes.has(clipId)) {
                places.set(next, [clipId, ...(places.get(next) ?? [])]);
            } else if (clipId && state === "done") {
                next = clipId;
            }
        }

        const waiting = new Set(came);

        try {
            for (const [before, clipIds] of [...places].toReversed()) {
                await deps.addToVideo(take.video, clipIds, before);

                for (const clipId of clipIds) {
                    waiting.delete(clipId);
                }
            }
        } catch (error) {
            for (const item of take.items.filter(({ clipId }) => clipId && waiting.has(clipId))) {
                setItem(id, item.key, { state: "failed", error: "It did not get into the video." });
            }

            deps.changed();
            throw error;
        }
    } else {
        const order = take.items.flatMap((item) => (item.clipId ? [item.clipId] : []));
        const video = await deps.startVideo(order, { title: take.title, format: take.format });
        changeTake(id, (now) => ({ ...now, video }));
    }

    deps.changed();
}
