import { connect, Page, type Target } from "@app/chrome-devtools/lib/cdp";
import { closeTab, openBackgroundTab } from "@app/chrome-devtools/lib/tabs";
import { semaphore } from "@genesiscz/utils/eval-engine/semaphore";
import { logger } from "@genesiscz/utils/logger";

const { log } = logger.scoped("x-browser");

/** Tabs that one process uses at once in one browser. More posts wait for a free tab; no window is opened for them. */
export const TABS_AT_ONCE = 6;

export interface OpenBrowser {
    port: number;
    /** Replaces the browser's own agent in our tabs; null keeps it. */
    userAgent: string | null;
    /** Called when our tabs are closed. A browser that is not ours stays as it is. */
    release(): Promise<void>;
}

interface Tab {
    target: Target;
    page: Page;
}

/**
 * Our tabs in one browser. All reads of this process share them: the browser is opened for the first read, a tab that
 * is done takes the next post, and the last `close()` closes our tabs and lets the browser go.
 */
export class BrowserSession {
    private readonly gate = semaphore(TABS_AT_ONCE);
    private opened: Promise<OpenBrowser> | null = null;
    private idle: Tab[] = [];
    /** The last close, which gives up this process's place in a shared browser. */
    private leaving: Promise<void> = Promise.resolve();
    private reads = 0;

    constructor(private readonly open: () => Promise<OpenBrowser>) {}

    async withPage<T>(signal: AbortSignal, work: (page: Page) => Promise<T>): Promise<T> {
        this.reads++;

        try {
            if (!(await this.gate.acquire(signal))) {
                signal.throwIfAborted();
            }

            try {
                const tab = this.idle.pop() ?? (await this.newTab());

                try {
                    const result = await work(tab.page);
                    this.idle.push(tab);
                    return result;
                } catch (error) {
                    // A tab that failed may be in any state, so it is not used again.
                    await this.drop(tab);
                    throw error;
                }
            } finally {
                this.gate.release();
            }
        } finally {
            this.reads--;
        }
    }

    /** Closes our tabs unless another read of this process still uses the browser; its own close comes later. */
    close(): Promise<void> {
        const { opened, idle } = this;

        if (opened && this.reads === 0) {
            this.opened = null;
            this.idle = [];
            this.leaving = this.leave(opened, idle);
        }

        return this.leaving;
    }

    private async leave(opened: Promise<OpenBrowser>, tabs: Tab[]): Promise<void> {
        await Promise.all(tabs.map((tab) => this.drop(tab)));
        const browser = await opened.catch(() => null);
        await browser?.release();
    }

    private async newTab(): Promise<Tab> {
        // A read that joined before the last close is done would lose its place, and its browser, to that close.
        await this.leaving.catch((error: unknown) => {
            log.debug({ error }, "the last close of the browser failed");
        });
        this.opened ??= this.open();
        let browser: OpenBrowser;

        try {
            browser = await this.opened;
        } catch (error) {
            this.opened = null;
            throw error;
        }

        const target = await openBackgroundTab(browser.port, "about:blank");
        const tab = { target, page: new Page(connect(target, browser.port), target) };

        try {
            await tab.page.enable(["Network", "Page", "Runtime"]);
            // A background tab is hidden, and a hidden page neither loads replies on scroll nor draws them.
            await tab.page.send("Emulation.setFocusEmulationEnabled", { enabled: true });

            if (browser.userAgent) {
                await tab.page.send("Network.setUserAgentOverride", { userAgent: browser.userAgent });
            }

            return tab;
        } catch (error) {
            await this.drop(tab);
            throw error;
        }
    }

    private async drop({ page, target }: Tab): Promise<void> {
        const browser = await this.opened?.catch(() => null);
        page.close();
        const port = browser?.port ?? Number(new URL(target.webSocketDebuggerUrl).port);
        await closeTab(port, target.id).catch((error: unknown) => {
            log.debug({ error, port, targetId: target.id }, "our tab was already gone");
        });
    }
}
