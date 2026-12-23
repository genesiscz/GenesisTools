import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { attach, type Page, probe } from "@app/chrome-devtools/lib/cdp";
import {
    defaultSpawnLogged,
    launchArgs,
    openBackgroundWindow,
    quitOwnedBrowser,
    withDisabledFeatures,
} from "@app/chrome-devtools/lib/launch";
import { browserById, browserExecutable, waitForCdp } from "@app/chrome-devtools/lib/resolve-attach";
import { idleDisplayWindowArgs } from "@genesiscz/utils/chrome-devtools/window-placement";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { findFreePort } from "@genesiscz/utils/net/free-port";
import { ARENA_GAMES, type ArenaGame, type ArenaResult, arenaTask, parseArenaResult } from "./arena-games";
import { withScratch } from "./fixture";
import { refusal, runExecutor, stored, type TrialPlan } from "./runner";
import { contentOf } from "./source";
import type { BenchExecutor } from "./types";

const { log } = logger.scoped("control-bench");
const WINDOW = { width: 1200, height: 860 };
/** Five levels of up to about 80 s with their pauses. */
const GAME_MS = 600_000;
const PAGE_MS = 20_000;

/** The folder must hold the arena's own pages. It is served from where it is and never copied. */
export function checkArena(folder: string): string {
    const root = resolve(folder);
    const missing = ["index.html", "cups.html", "arena.js", "games"].filter((name) => !existsSync(join(root, name)));
    if (missing.length) {
        throw new Error(`${root} is not the skydive-arena folder of MiniSkydive: no ${missing.join(", ")}.`);
    }

    return root;
}

/** The file a request path names, or undefined when it leaves the folder or is no file. */
export function arenaFile(root: string, pathname: string): string | undefined {
    let name: string;
    try {
        name = decodeURIComponent(pathname);
    } catch (error) {
        log.debug({ error, pathname }, "not a readable path");
        return undefined;
    }

    const path = resolve(root, `.${name.endsWith("/") ? `${name}index.html` : name}`);
    if (!path.startsWith(root + sep) || !existsSync(path) || !statSync(path).isFile()) {
        return undefined;
    }

    // A link inside the folder may point anywhere, and stat and the file server follow it.
    return realpathSync(path).startsWith(realpathSync(root) + sep) ? path : undefined;
}

/** One hash over every file that the arena can serve. Hidden files are left out: the system writes them by itself. */
export function arenaHash(folder: string): string {
    const root = checkArena(folder);
    const served = readdirSync(root, { recursive: true, encoding: "utf8" })
        .filter((name) => !name.split(sep).some((part) => part.startsWith(".")))
        .flatMap((name) => arenaFile(root, `/${name.split(sep).map(encodeURIComponent).join("/")}`) ?? []);
    return contentOf(served, root);
}

function serve(root: string) {
    return Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            const path = arenaFile(root, new URL(request.url).pathname);
            return path ? new Response(Bun.file(path)) : new Response("not found", { status: 404 });
        },
    });
}

interface Browser {
    pid: number;
    page: Page;
}

/** A Chrome of its own on a new profile. It opens inactive, without sound, and leaves with the trial. */
async function withBrowser<T>(url: string, use: (browser: Browser) => Promise<T>): Promise<T> {
    return withScratch("arena", async (folder) => {
        const chrome = browserById("chrome");
        const program = chrome ? browserExecutable({ browser: chrome }) : null;
        if (!program) {
            throw new Error("The arena needs Google Chrome.");
        }

        const port = await findFreePort();
        // On a loaded Mac the look at the displays can fail. The game still needs a page of this size.
        const placed = await idleDisplayWindowArgs(WINDOW);
        const base = launchArgs(port, {
            userDataDir: join(folder, "profile"),
            disposableProfile: true,
            background: true,
            windowArgs: placed.length ? placed : [`--window-size=${WINDOW.width},${WINDOW.height}`],
        });
        const args = withDisabledFeatures(
            [
                ...base,
                // A game calls a run invalid when its page is hidden or its sound cannot start.
                "--disable-backgrounding-occluded-windows",
                "--disable-renderer-backgrounding",
                "--disable-background-timer-throttling",
                "--autoplay-policy=no-user-gesture-required",
                "--mute-audio",
                "--force-renderer-accessibility",
            ],
            ["Translate"]
        );
        const child = defaultSpawnLogged([program, ...args], join(folder, "chrome.log"));
        let page: Page | undefined;
        try {
            if (!(await waitForCdp({ port, probe, timeoutMs: 30_000 }))) {
                throw new Error("Chrome did not start within 30 s.");
            }

            await openBackgroundWindow(port, url);
            page = await attach({ port, url: "127.0.0.1" });
            return await use({ pid: child.pid, page });
        } finally {
            page?.close();
            await quitOwnedBrowser({ port, pid: child.pid, kill: child.kill });
        }
    });
}

type Evaluating = Pick<Page, "evaluate">;

async function waitFor(page: Evaluating, expression: string, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
        signal.throwIfAborted();
        if (await page.evaluate(expression)) {
            return true;
        }

        await Bun.sleep(500);
    }

    return false;
}

/** How one page of the arena is set up, started and read. `cups` is a page of its own with other ids. */
interface GamePage {
    path(game: ArenaGame): string;
    ready: string;
    /** Selects the agent as player and gives back the prompt the arena writes for agents. */
    prepare: string;
    start: string;
    finished: string;
    /** An expression that gives `{score, levels}`. */
    read: string;
}

const COUNT_INPUTS = `window.__inputs = 0;
addEventListener("pointerdown", () => { window.__inputs++ }, true);
addEventListener("keydown", () => { window.__inputs++ }, true);`;

const CUPS_RUN = `JSON.parse(localStorage.getItem("livecua.arena.A1.runs.v1.1") || "[]").at(-1)`;
const cupsPage: GamePage = {
    path: () => "/cups.html?lang=en&role=agent",
    ready: `!!document.querySelector("#btnStart")`,
    prepare: `(() => { ${COUNT_INPUTS}
        document.querySelector("#agentGuide").click();
        const text = document.querySelector("#prompt").value;
        document.querySelector("#guideClose").click();
        return text; })()`,
    start: `document.querySelector("#btnStart").click()`,
    finished: `!!(${CUPS_RUN})?.summary`,
    read: `(() => { const run = ${CUPS_RUN};
        const levels = Map.groupBy(run.rounds, (r) => r.level);
        return { score: run.summary.score, inputs: window.__inputs,
            levels: [...levels].map(([level, rounds]) => ({ level, voided: rounds.some((r) => r.outcome === "void"),
                score: rounds.reduce((sum, r) => sum + r.points, 0) })) }; })()`,
};

const shellPage: GamePage = {
    path: (game) => `/?lang=en#${game.id}`,
    ready: `!!document.querySelector("#start")`,
    prepare: `(() => { ${COUNT_INPUTS}
        document.querySelector("#choose").click();
        document.querySelector('#role [data-value="agent"]').click();
        document.querySelector("#save").click();
        document.querySelector("#agentGuide").click();
        const text = document.querySelector("#prompt").value;
        document.querySelector("#close").click();
        // The page offers its full record as a download. Keep the text instead of a file.
        const make = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (blob) => { blob.text().then((text) => { window.__record = text }); return make(new Blob()) };
        HTMLAnchorElement.prototype.click = function () {};
        return text; })()`,
    start: `document.querySelector("#start").click()`,
    finished: `(() => { const button = document.querySelector("#download");
        if (button && !window.__record) button.click();
        return !!window.__record; })()`,
    read: `(() => { const run = JSON.parse(window.__record);
        return { score: run.average ?? null, inputs: window.__inputs,
            levels: run.rounds.map((r) => ({ level: r.level, score: r.score, voided: r.voided })) }; })()`,
};

function pageOf(game: ArenaGame): GamePage {
    return game.id === "cups" ? cupsPage : shellPage;
}

function explain(result: ArenaResult): string | undefined {
    if (result.score === null) {
        return "the game called every level invalid";
    }

    return result.inputs === 0 ? "no click or key reached the page" : undefined;
}

/** One game on a page that is open: starts it, lets the executor play, and reads the game's own record. */
export async function playGame(
    game: ArenaGame,
    { executor, signal, pid, page }: { executor: BenchExecutor; signal: AbortSignal; pid: number; page: Evaluating }
): ReturnType<TrialPlan["play"]> {
    const view = pageOf(game);
    if (!(await waitFor(page, view.ready, PAGE_MS, signal))) {
        throw new Error(`The page of ${game.id} did not open.`);
    }

    const prompt = String(await page.evaluate(view.prepare));
    await page.evaluate(view.start);
    // The game's clock does not wait for the executor, and the executor does not see the game's end.
    const end = new AbortController();
    const unplayed = new AbortController();
    const over = waitFor(page, view.finished, GAME_MS, AbortSignal.any([signal, unplayed.signal])).finally(() =>
        end.abort()
    );
    // A cancel rejects the wait while the executor still runs. Without a handler yet, that ends the process.
    over.catch((error: unknown) => log.debug({ error, game: game.id }, "the wait for the last level ended"));
    const { report } = await runExecutor(executor, arenaTask(game, prompt), {
        app: String(pid),
        timeoutMs: GAME_MS,
        signal: AbortSignal.any([signal, end.signal]),
    });
    const refused = refusal(report);
    if (refused) {
        // Nobody plays, so nobody waits for the last level.
        unplayed.abort();
        await Promise.allSettled([over]);
        return refused;
    }

    const finished = await over;
    const result = finished ? parseArenaResult(await page.evaluate(view.read)) : undefined;
    if (!result) {
        return {
            outcome: "failed",
            why: finished ? "the game's record was not readable" : "the game did not end in 10 minutes",
            values: {},
            report: stored(report),
        };
    }

    log.debug({ game: game.id, result: SafeJSON.stringify(result) }, "arena game scored");
    return {
        outcome: "measured",
        why: explain(result),
        values: { ...(result.score === null ? {} : { score: result.score }), inputs: result.inputs },
        samples: { levelScores: result.levels.map((level) => level.score) },
        report: stored(report),
    };
}

function gamePlan(game: ArenaGame, root: string): TrialPlan {
    return {
        name: game.id,
        needs: game.needs,
        async play({ executor, signal }) {
            const server = serve(root);
            try {
                const url = `http://127.0.0.1:${server.port}${pageOf(game).path(game)}`;
                return await withBrowser(url, ({ pid, page }) => playGame(game, { executor, signal, pid, page }));
            } finally {
                await server.stop(true);
            }
        },
    };
}

export function arenaPlans(folder: string): TrialPlan[] {
    const root = checkArena(folder);
    return ARENA_GAMES.map((game) => gamePlan(game, root));
}
