/**
 * Scrolls a page from the top to the bottom in steps, so lazy images and lazy sections load before a full-page
 * capture, then puts the scroll back where the tab had it.
 */
import type { CdpLike } from "@genesiscz/utils/chrome-devtools/cdp-like";
import { callInPage } from "@genesiscz/utils/chrome-devtools/evaluate";
import { logger } from "@genesiscz/utils/logger";

const { log } = logger.scoped("chrome-devtools:settle");

const DEFAULT_TIMEOUT_MS = 30_000;
/** The longest wait for the images of one step. */
const STEP_WAIT_MS = 1500;
/** Time for a lazy loader (an IntersectionObserver) to start its requests after a scroll. */
const START_MS = 150;
/** The longest wait for the lazy images the scroll did not reach. */
const REST_WAIT_MS = 3000;
/** How long the CDP call of one step may take beyond its own wait. */
const CALL_SLACK_MS = 10_000;

export interface SettleOptions {
    /** Default: one viewport. */
    stepPx?: number;
    /** For the whole pass. Default 30_000. */
    timeoutMs?: number;
}

export interface SettleResult {
    steps: number;
    images: number;
    notLoaded: number;
    timedOut: boolean;
    heightBefore: number;
    heightAfter: number;
}

interface PageState {
    x: number;
    y: number;
    viewport: number;
    height: number;
    images: number;
    notLoaded: number;
}

interface StepState {
    y: number;
    viewport: number;
    height: number;
}

/** Runs in the page. `notLoaded` is the expression of the handoff's check: `!complete || naturalWidth === 0`. */
function readState(): PageState {
    const root = document.documentElement;
    const images = [...document.images];
    return {
        x: window.scrollX,
        y: window.scrollY,
        viewport: window.innerHeight,
        height: Math.max(root.scrollHeight, document.body ? document.body.scrollHeight : 0),
        images: images.length,
        notLoaded: images.filter((image) => !image.complete || image.naturalWidth === 0).length,
    };
}

/**
 * Runs in the page: scrolls to `y`, then waits until each image in or above the viewport is complete, or `waitMs`
 * pass. Each image is waited for once, so an image that never loads does not hold every later step.
 */
async function scrollStep({ y, waitMs, startMs }: { y: number; waitMs: number; startMs: number }): Promise<StepState> {
    // "instant": a page with `scroll-behavior: smooth` is still at the old place when the step reads it.
    window.scrollTo({ top: y, left: 0, behavior: "instant" });
    await new Promise((resolve) => setTimeout(resolve, startMs));
    const scope = globalThis as unknown as Record<symbol, WeakSet<HTMLImageElement> | undefined>;
    const key = Symbol.for("genesis-tools.settle.waited");
    const waited = scope[key] ?? new WeakSet<HTMLImageElement>();
    scope[key] = waited;
    const pending = [...document.images].filter(
        (image) => !image.complete && !waited.has(image) && image.getBoundingClientRect().top < window.innerHeight
    );
    for (const image of pending) {
        waited.add(image);
    }

    if (pending.length > 0) {
        const loaded = pending.map(
            (image) =>
                new Promise((resolve) => {
                    image.addEventListener("load", resolve, { once: true });
                    image.addEventListener("error", resolve, { once: true });
                    if (image.complete) {
                        resolve(undefined);
                    }
                })
        );
        await Promise.race([Promise.all(loaded), new Promise((resolve) => setTimeout(resolve, waitMs))]);
    }

    const root = document.documentElement;
    return {
        y: window.scrollY,
        viewport: window.innerHeight,
        height: Math.max(root.scrollHeight, document.body ? document.body.scrollHeight : 0),
    };
}

/**
 * Runs in the page: a lazy image that is still not complete after the scroll (one beside the viewport, in a carousel
 * or a marquee, which no vertical scroll reaches) gets `loading="eager"` until it loads or `waitMs` pass, then
 * `lazy` again. Resolves how many it started.
 */
async function loadLazyRest({ waitMs }: { waitMs: number }): Promise<number> {
    const rest = [...document.images].filter((image) => !image.complete && image.loading === "lazy");
    for (const image of rest) {
        image.loading = "eager";
    }

    if (rest.length > 0) {
        const loaded = rest.map(
            (image) =>
                new Promise((resolve) => {
                    image.addEventListener("load", resolve, { once: true });
                    image.addEventListener("error", resolve, { once: true });
                    if (image.complete) {
                        resolve(undefined);
                    }
                })
        );
        await Promise.race([Promise.all(loaded), new Promise((resolve) => setTimeout(resolve, waitMs))]);
    }

    for (const image of rest) {
        image.loading = "lazy";
    }

    return rest.length;
}

/** Runs in the page: the scroll position back, and the step's bookkeeping gone. */
function restore({ x, y }: { x: number; y: number }): void {
    window.scrollTo({ top: y, left: x, behavior: "instant" });
    delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("genesis-tools.settle.waited")];
}

/**
 * Scrolls the page in steps of `stepPx` from the top, reads the height again after each step (a page can grow), and
 * stops at the bottom, where the page stops scrolling, or at the timeout. A timeout is a result, never an exception.
 * Lazy images the scroll did not reach are then loaded once (`loadLazyRest`). The scroll position the tab had is
 * restored, also when a step fails.
 */
export async function settlePage(cdp: CdpLike, options: SettleOptions = {}): Promise<SettleResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const before = await callInPage(cdp, readState, undefined);
    const stepPx = Math.max(1, Math.round(options.stepPx ?? before.viewport));
    let steps = 0;
    let timedOut = false;
    let y = 0;
    let lastY = -1;
    let forced = 0;
    try {
        while (true) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                timedOut = true;
                break;
            }

            const at = await callInPage(
                cdp,
                scrollStep,
                { y, waitMs: Math.min(STEP_WAIT_MS, remaining), startMs: START_MS },
                { timeoutMs: remaining + CALL_SLACK_MS }
            );
            steps++;
            if (at.y + at.viewport >= at.height - 1 || at.y <= lastY) {
                break;
            }

            lastY = at.y;
            y = at.y + stepPx;
        }

        // A step that reached the bottom can have ended after the deadline: the pass still ran out of time.
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            timedOut = true;
        } else if (!timedOut) {
            const waitMs = Math.min(REST_WAIT_MS, remaining);
            forced = await callInPage(cdp, loadLazyRest, { waitMs }, { timeoutMs: waitMs + CALL_SLACK_MS });
            timedOut = forced > 0 && Date.now() >= deadline;
        }
    } finally {
        await callInPage(cdp, restore, { x: before.x, y: before.y }).catch((error: unknown) => {
            log.warn({ error }, "could not restore the scroll position after the settle pass");
        });
    }

    const after = await callInPage(cdp, readState, undefined);
    const result: SettleResult = {
        steps,
        images: after.images,
        notLoaded: after.notLoaded,
        timedOut,
        heightBefore: before.height,
        heightAfter: after.height,
    };
    log.debug({ ...result, stepPx, timeoutMs, forced }, "settle pass done");
    return result;
}
