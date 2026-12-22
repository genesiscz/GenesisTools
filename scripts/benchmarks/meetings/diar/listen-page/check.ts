/**
 * The headless check of a built room-truth page (`RoomTruth.tsx` of this folder, built by `tools artifact build`).
 *
 *   bun scripts/benchmarks/meetings/diar/listen-page/check.ts --page <RoomTruth.html> --out <report.json> [--jobs 6]
 *
 * It opens the file from disk in headless Chromium and proves what the owner relies on:
 * - every player loads, "Play line" starts at the line and stops at its end (the overrun in seconds is reported);
 * - an answer on every line survives a reload;
 * - the export holds every answered line, with the side of its clip, under the format id `ledger.ts` reads;
 * - two quick clicks play one clip only, a clip that cannot be read says so, and with broken browser storage the page
 *   still takes and exports answers and says that it saves none;
 * - the page has no sideways scroll at 390, 900 and 1380 px, asks the network for nothing and logs no error.
 * The lines play in real time, so `--jobs` pages share them. The exit code is 1 when a check fails.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parsePositiveInt } from "@genesiscz/utils/cli/parse";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { type Browser, chromium, type Locator, type Page } from "playwright";

/** A line that stops this much after its end plays into the next speaker. */
const MAX_OVERRUN_SEC = 0.5;
/** A stop this much before the end cuts the line. */
const MAX_EARLY_SEC = 0.15;
const WIDTHS = [390, 900, 1380] as const;
const EXPORT_CHECK = "room-truth-v1";

interface PlayerResult {
    item: string;
    durationFinite: boolean;
    startedAtLead: boolean;
    overrunSec: number | null;
}

interface Exported {
    check: string;
    answers: Array<{ meeting: string; line: number; from: number; to: number; answer: string; side?: string }>;
}

const { values: args } = parseArgs({
    options: {
        page: { type: "string" },
        out: { type: "string" },
        jobs: { type: "string", default: "6" },
    },
});

async function open(
    browser: Browser,
    url: string,
    watch: { network: string[]; errors: string[] },
    before?: () => void
): Promise<Page> {
    const context = await browser.newContext({ acceptDownloads: true });
    if (before) {
        await context.addInitScript(before);
    }

    const page = await context.newPage();
    page.on("request", (request) => {
        if (!/^(file|data|blob):/.test(request.url())) {
            watch.network.push(request.url());
        }
    });
    page.on("pageerror", (error) => watch.errors.push(String(error)));
    page.on("console", (message) => {
        if (message.type() === "error") {
            watch.errors.push(message.text());
        }
    });
    await page.goto(url);
    await page.waitForSelector("[data-item]");
    return page;
}

interface Playback {
    /** Where the clip was when it was first heard; null when it never started. */
    first: number | null;
    /** Where the page stopped it; null when it did not stop, or when nobody waited for that. */
    stoppedAt: number | null;
    lead: number;
    seconds: number;
    durationFinite: boolean;
}

/** Follows the clip of one row by its own media events, each wait with a deadline, and pauses it at the end. */
async function playback(row: Locator, untilStop: boolean): Promise<Playback> {
    return row.locator("audio").evaluate(async (element: HTMLAudioElement, wait: boolean) => {
        const when = (ready: () => boolean, ms: number) =>
            new Promise<boolean>((resolve) => {
                const events = ["playing", "timeupdate", "pause", "ended"];
                const settle = (reached: boolean) => {
                    clearTimeout(deadline);
                    for (const event of events) {
                        element.removeEventListener(event, check);
                    }

                    resolve(reached);
                };
                const check = () => {
                    if (ready()) {
                        settle(true);
                    }
                };
                const deadline = setTimeout(() => settle(false), ms);
                for (const event of events) {
                    element.addEventListener(event, check);
                }

                check();
            });
        const seconds = Number(element.dataset.seconds);
        const started = await when(() => !element.paused && element.currentTime > 0, 5000);
        const first = started ? element.currentTime : null;
        const stopped = started && wait && (await when(() => element.paused, 1000 * (seconds + 3)));
        const stoppedAt = stopped ? element.currentTime : null;
        element.pause();
        return {
            first,
            stoppedAt,
            lead: Number(element.dataset.lead),
            seconds,
            durationFinite: Number.isFinite(element.duration),
        };
    }, untilStop);
}

/** Clicks "Play line" of one item and waits for the page's own stop. */
async function playLine(page: Page, item: string): Promise<PlayerResult> {
    const row = page.locator(`[data-item="${item}"]`);
    await row.scrollIntoViewIfNeeded();
    await row.getByRole("button", { name: /^Play line/ }).click();
    const { first, stoppedAt, lead, seconds, durationFinite } = await playback(row, true);
    return {
        item,
        durationFinite,
        startedAtLead: first !== null && Math.abs(first - lead) < 0.5,
        overrunSec: stoppedAt === null ? null : stoppedAt - (lead + seconds),
    };
}

/** Starts "Play with context" and reports whether the clip runs from its start. */
async function playContext(page: Page, item: string): Promise<boolean> {
    const row = page.locator(`[data-item="${item}"]`);
    await row.getByRole("button", { name: /^Play with/ }).click();
    const { first } = await playback(row, false);
    return first !== null && first < 1.5;
}

/** What goes wrong on a fresh page whose storage holds no answers object and refuses every write. */
async function hardships(browser: Browser, url: string): Promise<string[]> {
    const watch = { network: [] as string[], errors: [] as string[] };
    const page = await open(browser, url, watch, () => {
        Storage.prototype.getItem = () => "null";
        Storage.prototype.setItem = () => {
            throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        };
    });
    const failures: string[] = [];
    const rows = page.locator("[data-item]");
    await rows.first().locator('[data-line] [role="radio"]').first().click();
    if ((await answered(page)) !== 1) {
        failures.push("without browser storage a line takes no answer");
    }

    if (!(await page.getByRole("alert").filter({ hasText: "does not save your answers" }).isVisible())) {
        failures.push("the page does not say that it saves no answer");
    }

    if (!(await page.getByRole("button", { name: "Export answers" }).isEnabled())) {
        failures.push("without browser storage the answers cannot be exported");
    }

    if ((await rows.count()) > 1) {
        // Both clicks fall into one task, so the first clip still loads when the second one is asked for.
        const playing = await page.evaluate(async () => {
            const clips = [...document.querySelectorAll<HTMLElement>("[data-item]")].slice(0, 2);
            const heard = new Promise((resolve) => {
                clips[1]!.querySelector("audio")!.addEventListener("playing", resolve, { once: true });
                setTimeout(resolve, 5000);
            });
            for (const clip of clips) {
                clip.querySelector("button")!.click();
            }

            await heard;
            await new Promise((resolve) => setTimeout(resolve, 300));
            return clips.map((clip) => !clip.querySelector("audio")!.paused);
        });
        if (playing[0] || !playing[1]) {
            failures.push(`after two quick clicks the clips play like this: ${playing.join(", ")}`);
        }
    }

    const last = rows.last();
    await last.locator("audio").evaluate((audio: HTMLAudioElement) => {
        audio.src = "data:audio/webm;base64,AAAA";
    });
    await last.getByRole("button", { name: /^Play line/ }).click();
    const told = last.getByRole("alert").filter({ hasText: "does not play" });
    await told.waitFor({ timeout: 5000 }).catch(() => failures.push("a clip that cannot be read says nothing"));
    failures.push(...watch.errors.map((error) => `page error without browser storage: ${error}`));
    await page.context().close();
    return failures;
}

async function answered(page: Page): Promise<number> {
    return page.locator('[data-line] [role="radio"][aria-checked="true"]').count();
}

async function overflow(page: Page): Promise<Record<string, number>> {
    const widths: Record<string, number> = {};
    for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        widths[String(width)] = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth
        );
    }
    return widths;
}

async function main(): Promise<void> {
    if (!args.page || !args.out) {
        throw new Error("usage: check.ts --page <RoomTruth.html> --out <report.json> [--jobs 6]");
    }

    const url = pathToFileURL(resolve(args.page)).href;
    const jobs = parsePositiveInt("--jobs")(args.jobs);
    const watch = { network: [] as string[], errors: [] as string[] };
    const browser = await chromium.launch();
    try {
        const main = await open(browser, url, watch);
        const items = await main
            .locator("[data-item]")
            .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.item ?? ""));

        const players: PlayerResult[] = [];
        const context: boolean[] = [];
        await Promise.all(
            Array.from({ length: Math.min(jobs, items.length) }, async (_, job) => {
                const page = job === 0 ? main : await open(browser, url, watch);
                for (let index = job; index < items.length; index += jobs) {
                    players.push(await playLine(page, items[index]!));
                }

                context.push(await playContext(page, items[job]!));
                if (page !== main) {
                    await page.context().close();
                }
            })
        );

        // The first choice of every line; the answer itself does not matter, its survival does.
        for (const item of items) {
            await main.locator(`[data-item="${item}"] [data-line] [role="radio"]`).first().click();
        }

        const before = await answered(main);
        await main.reload();
        await main.waitForSelector("[data-item]");
        const after = await answered(main);

        const [download] = await Promise.all([
            main.waitForEvent("download"),
            main.getByRole("button", { name: "Export answers" }).click(),
        ]);
        const file = await download.path();
        const exported = SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }) as Exported;
        const keys = new Set(exported.answers.map((answer) => `${answer.meeting}#${answer.line}`));
        const missing = items.filter((item) => !keys.has(item));
        const sideless = exported.answers.filter((answer) => !answer.side);
        const widths = await overflow(main);
        const hard = await hardships(browser, url);

        const overruns = players.flatMap((player) => (player.overrunSec === null ? [] : [player.overrunSec]));
        const failures = [
            ...players
                .filter(
                    (player) =>
                        !player.durationFinite ||
                        !player.startedAtLead ||
                        player.overrunSec === null ||
                        player.overrunSec > MAX_OVERRUN_SEC ||
                        player.overrunSec < -MAX_EARLY_SEC
                )
                .map((player) => `player ${player.item}: ${SafeJSON.stringify(player)}`),
            ...(context.every(Boolean) ? [] : ["a clip did not play from its start with context"]),
            ...(before === items.length ? [] : [`${before} of ${items.length} lines took an answer`]),
            ...(after === items.length ? [] : [`${after} of ${items.length} answers survived the reload`]),
            ...(exported.check === EXPORT_CHECK ? [] : [`export check is ${exported.check}`]),
            ...(missing.length ? [`the export lacks ${missing.length} answered lines`] : []),
            ...(sideless.length ? [`${sideless.length} exported answers do not say the side of their clip`] : []),
            ...(download.suggestedFilename() === "room-truth-answers.json"
                ? []
                : [`export file name is ${download.suggestedFilename()}`]),
            ...Object.entries(widths).flatMap(([width, extra]) =>
                extra > 0 ? [`sideways scroll of ${extra} px at ${width} px`] : []
            ),
            ...hard,
            ...watch.network.map((request) => `network request: ${request}`),
            ...watch.errors.map((error) => `page error: ${error}`),
        ];
        const report = {
            page: resolve(args.page),
            offline: watch.network.length === 0,
            items: items.length,
            playersOk: players.length - failures.filter((line) => line.startsWith("player ")).length,
            lineStopOverrunSec: overruns.length
                ? { min: Math.min(...overruns), max: Math.max(...overruns) }
                : { min: null, max: null },
            contextPlays: context.every(Boolean),
            answeredBeforeReload: before,
            answersSurviveReload: after,
            exportCheck: exported.check,
            exportFile: download.suggestedFilename(),
            exportCount: exported.answers.length,
            exportMissing: missing.length,
            widths,
            network: watch.network,
            errors: watch.errors,
            failures,
            checkedAt: new Date().toISOString(),
        };
        writeFileSync(args.out, `${SafeJSON.stringify(report, null, 2)}\n`);
        out.info(
            `${report.items} items, ${report.playersOk} players ok, ${after} answers after reload, ` +
                `${report.exportCount} exported, ${failures.length} failures: ${args.out}`
        );
        for (const failure of failures) {
            out.log.error(failure);
        }

        process.exitCode = failures.length ? 1 : 0;
    } finally {
        await browser.close();
    }
}

await main();
