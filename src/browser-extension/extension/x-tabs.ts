import { NATIVE_HOST_NAME } from "../lib/host/messages";
import {
    isXTabAsk,
    X_ANSWER_MAX_CHARS,
    X_ORIGIN,
    X_SERVE,
    type XTabAsk,
    type XTabMessage,
} from "../lib/x-tabs/protocol";
import { ext } from "./chrome";

/**
 * Reads X for the terminal: opens a post in a background tab, and passes on what X's own page gets from its own
 * requests. It runs only while the user allows x.com in the options. It never touches a tab it did not open.
 */

/** X's queries that hold posts of a conversation. */
const WANTED = "/graphql/[\\w-]+/(TweetDetail|TweetResultByRestId)\\b";
/** Our tabs, each with the secret name its two scripts talk under. */
const tabs = new Map<number, string>();
/** The same tabs for the next worker, which closes what this one left. */
const TABS_KEY = "x.tabs";
const LAST_TRY_KEY = "x.lastTry";
/** A host that ends at once (another browser serves already, or it is not installed) is not asked again before this. */
const TRY_AGAIN_MS = 5 * 60_000;
/** A host that ran this long ended for a good reason, such as new code, so it is started again at once. */
const STEADY_MS = 10_000;

let port: chrome.runtime.Port | null = null;
let connecting = false;

function keepTabs(): Promise<void> {
    return ext.storage.session.set({ [TABS_KEY]: [...tabs.keys()] });
}

/**
 * Runs in X's page, before its own code: passes on the answers of the queries we want.
 * It is sent as text, so it uses nothing from outside its own body.
 */
function listenInPage(channel: string, wanted: string): void {
    if (Reflect.has(window, channel)) {
        return;
    }

    Object.defineProperty(window, channel, { value: true });
    const pattern = new RegExp(wanted);

    const tell = (url: string, status: number, reset: string | null, body: string) => {
        const name = pattern.exec(url)?.[1];

        if (name) {
            const detail = [name, status, reset ?? "", body].join("\n");
            document.dispatchEvent(new CustomEvent(channel, { detail }));
        }
    };

    // X's page for a guest sends its requests with fetch. The other way is heard too, for a page of X that uses it.
    window.fetch = new Proxy(window.fetch, {
        apply(target, self, args: Parameters<typeof fetch>) {
            const sent: Promise<Response> = Reflect.apply(target, self, args);
            const url = args[0] instanceof Request ? args[0].url : String(args[0]);

            if (pattern.test(url)) {
                sent.then(async (response) => {
                    const copy = response.clone();
                    tell(url, copy.status, copy.headers.get("x-rate-limit-reset"), await copy.text());
                }).catch((error: unknown) => {
                    console.debug("[genesis-tools] an answer of X could not be read", error);
                });
            }

            return sent;
        },
    });
    XMLHttpRequest.prototype.open = new Proxy(XMLHttpRequest.prototype.open, {
        apply(target, self: XMLHttpRequest, args: [string, string | URL]) {
            const url = String(args[1]);

            if (pattern.test(url)) {
                self.addEventListener("loadend", () => {
                    const readable = self.responseType === "" || self.responseType === "text";
                    const body = readable ? self.responseText : "";
                    tell(url, self.status, self.getResponseHeader("x-rate-limit-reset"), body);
                });
            }

            return Reflect.apply(target, self, args);
        },
    });

    // The browser draws no frame in a hidden tab, and X's list loads its next replies while it draws. So this tab,
    // and only this one, takes itself for a visible one.
    window.requestAnimationFrame = (draw) => window.setTimeout(() => draw(performance.now()), 16);
    window.cancelAnimationFrame = (id) => window.clearTimeout(id);
    Object.defineProperty(document, "hidden", { get: () => false });
    Object.defineProperty(document, "visibilityState", { get: () => "visible" });
}

/** Runs beside X's page, where the page cannot reach it: hands its answers to the worker. Also sent as text. */
function relayToWorker(channel: string): void {
    if (Reflect.has(window, channel)) {
        return;
    }

    Object.defineProperty(window, channel, { value: true });
    const toWorker = chrome.runtime.connect({ name: channel });
    document.addEventListener(channel, (event) => {
        if (event instanceof CustomEvent && typeof event.detail === "string") {
            toWorker.postMessage(event.detail);
        }
    });
}

function scrollDown(): void {
    window.scrollTo(0, document.documentElement.scrollHeight);
    // A hidden tab does not report a scroll until it is drawn.
    document.dispatchEvent(new Event("scroll", { bubbles: true }));
}

function hasAccount(): boolean {
    return /(?:^|; )twid=/.test(document.cookie);
}

async function openTab(): Promise<number> {
    const windows = await ext.windows.getAll({ windowTypes: ["normal"] });
    const usable = windows.filter((one) => !one.incognito);
    const window = usable.find((one) => one.focused) ?? usable[0];

    if (window?.id === undefined) {
        throw new Error("the browser has no open window for a background tab");
    }

    const tab = await ext.tabs.create({ windowId: window.id, url: "about:blank", active: false });

    if (tab.id === undefined) {
        throw new Error("the browser opened no tab");
    }

    tabs.set(tab.id, `gt${crypto.randomUUID().replaceAll("-", "")}`);
    await keepTabs();
    return tab.id;
}

async function close(tab: number): Promise<void> {
    if (tabs.delete(tab)) {
        await keepTabs();
        await ext.tabs.remove(tab);
    }
}

/** For the end of the port: nobody is left to ask for our tabs. */
function closeAll(): void {
    for (const tab of [...tabs.keys()]) {
        close(tab).catch((error: unknown) => {
            console.debug("[genesis-tools] a tab for X could not be closed", error);
        });
    }
}

async function run<T>(tab: number, func: () => T): Promise<unknown> {
    if (!tabs.has(tab)) {
        throw new Error("the tab is closed");
    }

    const [frame] = await ext.scripting.executeScript({ target: { tabId: tab }, func });
    return frame?.result;
}

/** What the terminal is told after the request ran. */
async function carryOut(asked: Exclude<XTabAsk, { op: "open" }>): Promise<boolean | null> {
    switch (asked.op) {
        case "signedIn":
            return (await run(asked.tab, hasAccount)) === true;
        case "scroll":
            await run(asked.tab, scrollDown);
            return null;
        case "close":
            await close(asked.tab);
            return null;
    }
}

/** Answers on the port that asked. A port that is closed by then gets nothing, and neither does the one after it. */
async function answer(asked: XTabAsk, from: chrome.runtime.Port): Promise<void> {
    const { id } = asked;
    const reply = (message: XTabMessage) => {
        if (port === from) {
            from.postMessage(message);
        }
    };

    try {
        if (asked.op === "open") {
            const tab = await openTab();

            if (port !== from) {
                await close(tab);
                return;
            }

            reply({ id, ok: true, data: tab });
            // After the reply, so the terminal knows the tab before its first answer comes.
            await ext.tabs.update(tab, { url: `https://x.com/i/status/${asked.post}` });
            return;
        }

        reply({ id, ok: true, data: await carryOut(asked) });
    } catch (error) {
        reply({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
}

/** The page's scripts, put in while its document is still loading: long before X's code asks for the post. */
async function listenTo(tabId: number, channel: string): Promise<void> {
    const target = { tabId };
    await ext.scripting.executeScript({ target, injectImmediately: true, func: relayToWorker, args: [channel] });
    await ext.scripting.executeScript({
        target,
        injectImmediately: true,
        world: "MAIN",
        func: listenInPage,
        args: [channel, WANTED],
    });
}

ext.tabs.onUpdated.addListener((tabId, change, tab) => {
    const channel = tabs.get(tabId);

    if (channel && change.status === "loading" && tab.url?.startsWith("https://x.com/")) {
        listenTo(tabId, channel).catch((error: unknown) => {
            console.warn("[genesis-tools] X's page could not be listened to", error);
        });
    }
});

ext.tabs.onRemoved.addListener((tabId) => {
    if (tabs.delete(tabId)) {
        void keepTabs();
    }
});

ext.runtime.onConnect.addListener((page) => {
    const tab = page.sender?.tab?.id;

    // The name is a secret of this worker and that one tab, so nothing else can speak for X's page.
    if (tab === undefined || tabs.get(tab) !== page.name) {
        return;
    }

    page.onMessage.addListener((message) => {
        const [name = "", status = "", reset = "", ...body] = String(message).split("\n");
        const text = body.join("\n");
        const resetAt = Number(reset) > 0 ? Number(reset) * 1000 : null;
        send({
            event: "answer",
            tab,
            name,
            status: Number(status),
            resetAt,
            // Cut JSON does not parse, so the reader sees an answer it cannot use, not a wrong one.
            body: text.slice(0, X_ANSWER_MAX_CHARS),
        });
    });
});

function send(message: XTabMessage): void {
    port?.postMessage(message);
}

/** Tabs that a worker left when it was ended in the middle of a read. */
async function closeLeftTabs(): Promise<void> {
    const left = (await ext.storage.session.get([TABS_KEY]))[TABS_KEY];

    for (const id of Array.isArray(left) ? left : []) {
        if (typeof id === "number" && !tabs.has(id)) {
            await ext.tabs.remove(id).catch((error: unknown) => {
                console.debug("[genesis-tools] a tab that an earlier worker left is gone already", error);
            });
        }
    }

    await keepTabs();
}

/**
 * Opens the port that the terminal's reads come through, when the user allows x.com. An open port keeps this worker
 * awake, which costs almost no CPU while nobody reads.
 */
export async function offerXTabs({ now = false }: { now?: boolean } = {}): Promise<void> {
    if (port || connecting) {
        return;
    }

    connecting = true;

    try {
        if (!(await ext.permissions.contains({ origins: [X_ORIGIN] }))) {
            return;
        }

        const last = (await ext.storage.session.get([LAST_TRY_KEY]))[LAST_TRY_KEY];

        if (!now && typeof last === "number" && Date.now() - last < TRY_AGAIN_MS) {
            return;
        }

        await ext.storage.session.set({ [LAST_TRY_KEY]: Date.now() });
        await closeLeftTabs();
        const opened = ext.runtime.connectNative(NATIVE_HOST_NAME);
        const since = Date.now();
        port = opened;
        opened.onMessage.addListener((message) => {
            if (isXTabAsk(message)) {
                void answer(message, opened);
                return;
            }

            // A host of older code than this build knows no such port, and would keep it open for nothing.
            console.warn("[genesis-tools] the native host offers no X tabs", message);
            opened.disconnect();
            port = null;
        });
        opened.onDisconnect.addListener(() => {
            console.info("[genesis-tools] the X port closed", ext.runtime.lastError?.message ?? "");
            port = null;
            closeAll();

            if (Date.now() - since >= STEADY_MS) {
                void offerXTabs({ now: true });
            }
        });
        opened.postMessage({ command: X_SERVE });
    } finally {
        connecting = false;
    }
}

function stopXTabs(): void {
    port?.disconnect();
    port = null;
    closeAll();
}

/** Follows the user's choice in the options at once, and the last choice at each start of the worker. */
export function watchXPermission(): void {
    ext.permissions.onAdded.addListener(({ origins }) => {
        if (origins?.includes(X_ORIGIN)) {
            void offerXTabs({ now: true });
        }
    });
    ext.permissions.onRemoved.addListener(({ origins }) => {
        if (origins?.includes(X_ORIGIN)) {
            stopXTabs();
        }
    });
    void offerXTabs().catch((error: unknown) => {
        console.warn("[genesis-tools] X could not be offered to the terminal", error);
    });
}
