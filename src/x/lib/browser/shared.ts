import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { launchHeadlessChrome } from "@app/chrome-devtools/lib/headless";
import { requestBrowserClose } from "@app/chrome-devtools/lib/launch";
import {
    type BrowserId,
    browserById,
    browserExecutable,
    installedBrowsers,
} from "@app/chrome-devtools/lib/resolve-attach";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { isProcessAliveSince } from "@genesiscz/utils/process-identity";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { atomicWriteFileSync, Storage } from "@genesiscz/utils/storage/storage";
import { z } from "zod";
import type { OpenBrowser } from "./session";

const { log } = logger.scoped("x-browser");
/** A launch on a new profile takes a few seconds; the others wait for it instead of launching their own. */
const LOCK_TIMEOUT_MS = 45_000;
const CLOSE_WAIT_MS = 8_000;
/** Chrome first: its headless mode needs nothing switched off. Any other installed Chromium browser does as well. */
const PREFERRED: BrowserId[] = ["chrome", "brave", "edge", "chromium"];

const leaseSchema = z.object({ users: z.array(z.object({ pid: z.number(), since: z.number() })) });
type Lease = z.infer<typeof leaseSchema>["users"][number];

interface Endpoint {
    port: number;
    userAgent: string;
}

export function browserDir(name: string): string {
    return toolDataDir("x", "browser", name);
}

export function headlessBrowserId(): BrowserId | null {
    const installed = installedBrowsers();
    return PREFERRED.find((id) => installed.includes(id)) ?? installed[0] ?? null;
}

/** Runs `work` while no other process starts, joins or leaves this browser. */
export function withBrowserLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
    mkdirSync(dir, { recursive: true });
    return new Storage("x").withFileLock({ file: `${dir}.browser`, fn: work, timeout: LOCK_TIMEOUT_MS });
}

function leasePath(dir: string): string {
    return `${dir}.users.json`;
}

/** The other processes that use this browser now. One that ended without leaving does not count, also when its pid is taken again. */
export function otherUsers(dir: string): Lease[] {
    const path = leasePath(dir);
    const parsed = existsSync(path) ? leaseSchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8"))) : null;
    return parsed?.success
        ? parsed.data.users.filter(({ pid, since }) => pid !== process.pid && isProcessAliveSince(pid, since))
        : [];
}

function setUsers(dir: string, users: Lease[]): void {
    atomicWriteFileSync(leasePath(dir), SafeJSON.stringify({ users }));
}

/**
 * The browser that runs on this profile, or null. The port file outlives its browser, so the browser on that port must
 * also carry the socket path the file names: another browser may have the port by now.
 */
export async function runningOn(dir: string): Promise<Endpoint | null> {
    const file = join(dir, "DevToolsActivePort");

    if (!existsSync(file)) {
        return null;
    }

    const [port, socket] = readFileSync(file, "utf8").split("\n");

    try {
        const answer = await fetch(`http://127.0.0.1:${Number(port)}/json/version`, {
            signal: AbortSignal.timeout(2000),
        });
        const version = z
            .object({ webSocketDebuggerUrl: z.string(), "User-Agent": z.string() })
            .parse(await answer.json());
        return socket && version.webSocketDebuggerUrl.endsWith(socket.trim())
            ? { port: Number(port), userAgent: version["User-Agent"] }
            : null;
    } catch (error) {
        log.debug({ error, dir }, "no browser runs on this profile");
        return null;
    }
}

/** Asks the browser to quit and waits until it is gone, so the next launch finds the profile free. */
export async function closeBrowser(dir: string, port: number): Promise<void> {
    await requestBrowserClose(port);
    const deadline = Date.now() + CLOSE_WAIT_MS;

    while (await runningOn(dir)) {
        if (Date.now() >= deadline) {
            throw new Error(`the browser on port ${port} did not close within ${CLOSE_WAIT_MS / 1000} s`);
        }

        await Bun.sleep(200);
    }
}

/**
 * Joins the headless browser on this profile, or starts it. Every process of this Mac shares the one browser, so ten
 * agents open ten tabs and not ten browsers. The last one to leave closes it.
 */
export function joinSharedBrowser(dir: string, browser: BrowserId | null): Promise<OpenBrowser> {
    return withBrowserLock(dir, async () => {
        const users = otherUsers(dir);
        let endpoint = await runningOn(dir);
        let leave = () => {};

        if (!endpoint) {
            const kind = browser ? browserById(browser) : undefined;
            const binary = kind ? browserExecutable({ browser: kind }) : null;

            if (!binary) {
                throw new Error("no Chromium browser is installed (Chrome, Brave, Edge or Chromium)");
            }

            const started = await launchHeadlessChrome({
                binary,
                userDataDir: dir,
                extraArgs: ["--window-size=1200,2400", "--mute-audio"],
            });
            leave = started.leave;
            endpoint = await runningOn(dir);

            if (!endpoint) {
                await started.close();
                throw new Error("the headless browser started but does not answer");
            }
        }

        const { port, userAgent } = endpoint;
        setUsers(dir, [...users, { pid: process.pid, since: Date.now() }]);
        // This process may end first while another one still reads.
        leave();
        log.debug({ port, dir, others: users.length }, "joined the shared browser");

        return {
            port,
            // X sends a page that calls itself headless no posts at all.
            userAgent: userAgent.replace("HeadlessChrome", "Chrome"),
            release: () =>
                withBrowserLock(dir, async () => {
                    const others = otherUsers(dir);
                    setUsers(dir, others);

                    if (others.length === 0) {
                        await closeBrowser(dir, port);
                    }
                }),
        };
    });
}
