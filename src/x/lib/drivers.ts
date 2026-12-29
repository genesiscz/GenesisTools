import { xTabsService } from "@app/browser-extension/lib/x-tabs/client";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { defineDriver, defineDrivers, X_HTTP_DRIVERS, type XLimit } from "@genesiscz/utils/x";
import { withExtensionPage } from "./browser/extension";
import { findOwnBrowser } from "./browser/own";
import { PROFILE_DIR_NAME, signInOf } from "./browser/profile";
import { readStatusPage } from "./browser/read-page";
import { BrowserSession, TABS_AT_ONCE } from "./browser/session";
import { browserDir, headlessBrowserId, joinSharedBrowser } from "./browser/shared";
import { devToolsPage } from "./browser/status-page";

/** An account is read at the pace of a person, not of a program: X may lock one that reads too fast. */
const ACCOUNT_LIMIT: XLimit = { requests: 60, windowMs: 15 * 60_000, parallel: TABS_AT_ONCE, pool: "account" };

const DEBUG_PORT_FIX = toolCommand("chrome-devtools restart", "--browser", "brave", "--port", "9222");
const SIGN_IN_FIX = toolCommand("x login");
const ALLOW_FIX =
    'open the options of the GenesisTools extension in your browser and press "Allow x.com" (the extension must be loaded and up to date)';

const ownSession = new BrowserSession(async () => {
    const own = await findOwnBrowser();

    if (!own) {
        throw new Error("your browser no longer answers on its debug port");
    }

    // The browser is the user's: our tabs go, everything else stays.
    return { port: own.port, userAgent: null, release: async () => {} };
});

/** The user's own running browser, in background tabs. Never started, restarted or closed by us. */
const brave = defineDriver({
    label: "your own Brave (or Chrome) over its debug port, in background tabs, as you",
    access: "account",
    gives: "all-replies",
    limit: ACCOUNT_LIMIT,
    async ready() {
        const own = await findOwnBrowser();
        return own
            ? { ok: true, note: `${own.browser} on port ${own.port}` }
            : { ok: false, reason: "your browser runs without a debug port", fix: DEBUG_PORT_FIX };
    },
    read: ({ ref, replies }, ctx) =>
        ownSession.withPage(ctx.signal, (page) =>
            readStatusPage(devToolsPage(page), {
                ref,
                replies,
                ctx,
                signIn: { message: "your browser is not signed in to x.com", fix: "sign in to x.com in it" },
            })
        ),
    close: () => ownSession.close(),
});

/** The user's own running browser again, for the usual day on which it has no debug port. */
const extension = defineDriver({
    label: "your own browser through the GenesisTools extension, in background tabs, as you",
    access: "account",
    gives: "all-replies",
    limit: ACCOUNT_LIMIT,
    async ready() {
        return xTabsService()
            ? { ok: true }
            : { ok: false, reason: "no browser with the GenesisTools extension allows x.com now", fix: ALLOW_FIX };
    },
    read: ({ ref, replies }, ctx) =>
        withExtensionPage(ctx.signal, (page) =>
            readStatusPage(page, {
                ref,
                replies,
                ctx,
                signIn: { message: "your browser is not signed in to x.com", fix: "sign in to x.com in it" },
            })
        ),
});

const profileSession = new BrowserSession(() =>
    joinSharedBrowser(browserDir(PROFILE_DIR_NAME), signInOf()?.browser ?? null)
);

/** The tool's own profile, where the user signed in once: headless, shared by every process. */
const profile = defineDriver({
    label: "a separate browser profile where you signed in once, headless, as you",
    access: "account",
    gives: "all-replies",
    limit: ACCOUNT_LIMIT,
    async ready() {
        const signIn = signInOf();
        return signIn
            ? { ok: true, note: `${signIn.browser}, signed in ${signIn.at.slice(0, 10)}` }
            : { ok: false, reason: "nobody signed in to this profile yet", fix: SIGN_IN_FIX };
    },
    read: ({ ref, replies }, ctx) =>
        profileSession.withPage(ctx.signal, (page) =>
            readStatusPage(devToolsPage(page), {
                ref,
                replies,
                ctx,
                signIn: { message: "the profile is no longer signed in to x.com", fix: SIGN_IN_FIX },
            })
        ),
    close: () => profileSession.close(),
});

const anonymousSession = new BrowserSession(() => joinSharedBrowser(browserDir("anonymous"), headlessBrowserId()));

/** A headless browser that is signed in nowhere: X's own page, for the day X refuses plain requests. */
const anonymous = defineDriver({
    label: "a headless browser without an account, shared and kept, for when X refuses plain requests",
    access: "anonymous",
    gives: "first-replies",
    limit: { requests: 100, windowMs: 15 * 60_000, parallel: TABS_AT_ONCE },
    async ready() {
        const id = headlessBrowserId();
        return id
            ? { ok: true, note: id }
            : { ok: false, reason: "no Chromium browser is installed (Chrome, Brave, Edge or Chromium)", fix: null };
    },
    read: ({ ref, replies }, ctx) =>
        anonymousSession.withPage(ctx.signal, (page) => readStatusPage(devToolsPage(page), { ref, replies, ctx })),
    close: () => anonymousSession.close(),
});

/**
 * Every way to read X, in the order they are asked: the free doors first, then the browsers. A new one is a
 * `defineDriver` and one entry here (or in `X_HTTP_DRIVERS` when it needs no browser).
 */
export const X_DRIVERS = defineDrivers({ ...X_HTTP_DRIVERS, brave, extension, profile, anonymous });

export type XDriverId = keyof typeof X_DRIVERS;
export const X_DRIVER_IDS = [
    "fx",
    "guest",
    "vx",
    "oembed",
    "brave",
    "extension",
    "profile",
    "anonymous",
] as const satisfies readonly XDriverId[];
