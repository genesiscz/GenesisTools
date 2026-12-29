import { browserVersion } from "@app/chrome-devtools/lib/cdp";
import { mainProfileBrowserOnPort } from "@app/chrome-devtools/lib/launch";
import {
    type BrowserId,
    CDP_PORTS,
    discoverListeningCdpPorts,
    mergeProbePorts,
    readDevToolsActivePortsFromDisk,
} from "@app/chrome-devtools/lib/resolve-attach";

export interface OwnBrowser {
    port: number;
    browser: BrowserId;
}

/** The user's own browser on its own profile, when it answers on a debug port. Test browsers do not count. */
export async function findOwnBrowser(): Promise<OwnBrowser | null> {
    const ports = mergeProbePorts(CDP_PORTS, discoverListeningCdpPorts(), readDevToolsActivePortsFromDisk());
    const answers = await Promise.all(ports.map(async (port) => ((await browserVersion(port)) ? port : null)));
    const found = answers.flatMap((port): OwnBrowser[] => {
        const browser = port === null ? null : mainProfileBrowserOnPort(port);
        return port !== null && browser ? [{ port, browser }] : [];
    });
    return found.find((one) => one.browser === "brave") ?? found[0] ?? null;
}
