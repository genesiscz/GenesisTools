import { targets } from "@app/chrome-devtools/lib/cdp";
import { discoverListeningCdpPorts } from "@app/chrome-devtools/lib/resolve-attach";
import { createTabDriver, type TabDriver } from "@app/chrome-devtools/lib/tab-driver";
import { closeTab } from "@app/chrome-devtools/lib/tabs";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { BROWSER_DEVTOOLS_PORT } from "@genesiscz/utils/net/ports";

const log = logger.child({ component: "heureka:browser" });

export const HEUREKA_HOME = "https://www.heureka.cz/";
/** A request inside the tab: Heureka's API answers in about a second; a challenge page can take longer. */
const FETCH_DEADLINE_MS = 45_000;

/** No browser with a debug port, or the tab could not be opened. The message names the command that fixes it. */
export class HeurekaBrowserError extends Error {
    override name = "HeurekaBrowserError";
}

export interface InPageResponse {
    status: number;
    text: string;
}

/**
 * The in-tab program of one request. The tab was on www.heureka.cz when it was picked and can have moved since, so
 * the program checks the origin itself before it sends anything.
 */
export function heurekaFetchSource(
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string }
): string {
    return `async () => {
        if (location.origin !== ${SafeJSON.stringify(new URL(HEUREKA_HOME).origin)}) {
            throw new Error("the heureka tab left www.heureka.cz, so no request was sent");
        }
        const response = await fetch(${SafeJSON.stringify(url)}, {
            method: ${SafeJSON.stringify(init.method ?? "GET")},
            credentials: "include",
            headers: ${SafeJSON.stringify(init.headers ?? {})},
            body: ${init.body === undefined ? "undefined" : SafeJSON.stringify(init.body)},
        });
        return { status: response.status, text: await response.text() };
    }`;
}

/**
 * Heureka sits behind Cloudflare and DataDome: a plain fetch, curl with a Chrome user agent included, gets HTTP 403.
 * So every request runs inside a real tab of the user's browser on www.heureka.cz (Runtime.evaluate of a fetch),
 * with that tab's cookies. One tab serves the whole run: an open www.heureka.cz tab when there is one (never
 * navigated, only evaluated in), else a new background tab on the home page.
 */
export class HeurekaTab {
    private constructor(
        private readonly driver: TabDriver,
        readonly port: number,
        readonly tabId: string,
        readonly opened: boolean
    ) {}

    static async open(opts: { port?: number } = {}): Promise<HeurekaTab> {
        const port = opts.port ?? (await chooseHeurekaPort());
        const driver = createTabDriver(port);
        try {
            const existing = (await driver.tabs()).find((tab) => tab.url.startsWith(HEUREKA_HOME));
            if (existing) {
                log.debug({ port, tabId: existing.id }, "heureka: using an open www.heureka.cz tab");
                return new HeurekaTab(driver, port, existing.id, false);
            }

            const tab = await driver.open(HEUREKA_HOME);
            log.info({ port, tabId: tab.id }, "heureka: opened a www.heureka.cz tab");
            return new HeurekaTab(driver, port, tab.id, true);
        } catch (error) {
            driver.close();
            throw new HeurekaBrowserError(
                `Could not reach a www.heureka.cz tab in the browser on port ${port}: ${error instanceof Error ? error.message : String(error)}. Check the browser with: ${toolCommand("chrome-devtools", "attach")}`
            );
        }
    }

    /** `fetch(url, init)` inside the tab; the answer's status and text. */
    async fetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
        const source = heurekaFetchSource(url, init);
        const answer = await this.driver.evaluate(this.tabId, source, { deadlineMs: FETCH_DEADLINE_MS });
        if (!isInPageResponse(answer)) {
            throw new Error(`The heureka tab answered ${url} with no response`);
        }

        log.debug({ url, status: answer.status, bytes: answer.text.length }, "heureka request");
        return answer;
    }

    /** Closes the tab when this run opened it (a tab the user had open stays), then the CDP connection. */
    async close(): Promise<void> {
        try {
            if (this.opened) {
                await closeTab(this.port, this.tabId);
            }
        } catch (error) {
            log.debug({ error, tabId: this.tabId }, "heureka: the tab this run opened did not close");
        } finally {
            this.driver.close();
        }
    }
}

function isInPageResponse(value: unknown): value is InPageResponse {
    return (
        typeof value === "object" &&
        value !== null &&
        "status" in value &&
        typeof value.status === "number" &&
        "text" in value &&
        typeof value.text === "string"
    );
}

/** The browser to use: the one with a www.heureka.cz tab, else the default port 9222, else the only debug port. */
export async function chooseHeurekaPort(): Promise<number> {
    const ports = discoverListeningCdpPorts();
    if (ports.length === 0) {
        throw new HeurekaBrowserError(
            `No browser listens on a debug port, and Heureka answers only a real browser tab. Find one with ${toolCommand("chrome-devtools", "attach")}, or restart Brave with a debug port: ${toolCommand("chrome-devtools", "restart", "--browser", "brave", "--port", String(BROWSER_DEVTOOLS_PORT))}`
        );
    }

    for (const port of ports) {
        const pages = await targets(port).catch((error: unknown) => {
            log.debug({ error, port }, "heureka: a debug port did not list its tabs");
            return [];
        });
        if (pages.some((target) => target.type === "page" && target.url.startsWith(HEUREKA_HOME))) {
            return port;
        }
    }

    return ports.includes(BROWSER_DEVTOOLS_PORT) ? BROWSER_DEVTOOLS_PORT : ports[0];
}
