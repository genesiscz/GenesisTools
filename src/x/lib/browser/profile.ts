import { existsSync, readFileSync } from "node:fs";
import { attach } from "@app/chrome-devtools/lib/cdp";
import { launchCdpBrowser } from "@app/chrome-devtools/lib/launch";
import { BROWSER_APPS, type BrowserId, installedBrowsers } from "@app/chrome-devtools/lib/resolve-attach";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { findFreePort } from "@genesiscz/utils/net/free-port";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/storage";
import { z } from "zod";
import { browserDir, closeBrowser, headlessBrowserId, otherUsers, runningOn, withBrowserLock } from "./shared";

const { log } = logger.scoped("x-browser");
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const LOOK_EVERY_MS = 1_500;
const SIGNED_IN = "/(?:^|; )twid=/.test(document.cookie)";

export const PROFILE_DIR_NAME = "profile";

const signInSchema = z.object({ browser: z.string(), at: z.string() });
export type SignIn = z.infer<typeof signInSchema>;

function signInPath(): string {
    return `${browserDir(PROFILE_DIR_NAME)}.signed-in.json`;
}

/** Which browser made the profile and when the user signed in there, or null when that never happened. */
export function signInOf(): SignIn | null {
    const path = signInPath();
    const parsed = existsSync(path) ? signInSchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8"))) : null;
    return parsed?.success ? parsed.data : null;
}

function signInBrowser(): BrowserId | null {
    return installedBrowsers().includes("brave") ? "brave" : headlessBrowserId();
}

async function waitForSignIn(port: number, signal: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;

    while (Date.now() < deadline) {
        signal.throwIfAborted();

        try {
            const page = await attach({ port, url: "x.com" });

            try {
                if ((await page.evaluate(SIGNED_IN)) === true) {
                    return true;
                }
            } finally {
                page.close();
            }
        } catch (error) {
            // The page is between two documents, or the user closed the window.
            log.debug({ error, port }, "the sign-in page did not answer");

            if (!(await runningOn(browserDir(PROFILE_DIR_NAME)))) {
                return false;
            }
        }

        await Bun.sleep(LOOK_EVERY_MS);
    }

    return false;
}

export interface SignInResult {
    ok: boolean;
    message: string;
}

/** Opens the tool's own profile in a window for the user to sign in to X, and closes it when that is done. */
export function signInToProfile({
    signal,
    onOpen,
}: {
    signal: AbortSignal;
    onOpen: (app: string) => void;
}): Promise<SignInResult> {
    const dir = browserDir(PROFILE_DIR_NAME);

    return withBrowserLock(dir, async () => {
        if (otherUsers(dir).length > 0) {
            return { ok: false, message: "another read uses this profile now; try again when it is done" };
        }

        const running = await runningOn(dir);

        if (running) {
            await closeBrowser(dir, running.port);
        }

        const browser = signInBrowser();

        if (!browser) {
            return { ok: false, message: "no Chromium browser is installed (Chrome, Brave, Edge or Chromium)" };
        }

        const port = await findFreePort();
        await launchCdpBrowser({ browser, port, userDataDir: dir, url: "https://x.com/i/flow/login" });
        onOpen(BROWSER_APPS[browser] ?? browser);

        try {
            if (!(await waitForSignIn(port, signal))) {
                return { ok: false, message: "the window closed, or nobody signed in within 10 minutes" };
            }

            atomicWriteFileSync(signInPath(), SafeJSON.stringify({ browser, at: new Date().toISOString() }));
            return { ok: true, message: "signed in; the profile driver can read now" };
        } finally {
            await closeBrowser(dir, port).catch((error: unknown) => {
                log.warn({ error, port }, "the sign-in window did not close");
            });
        }
    });
}
