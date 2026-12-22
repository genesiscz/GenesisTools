/** archive: each page as one folder (one full image, MHTML, HTML, text, meta.json) and a README.md of the run. */

import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { CdpLike } from "@genesiscz/utils/chrome-devtools/cdp-like";
import { callInPage } from "@genesiscz/utils/chrome-devtools/evaluate";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatLocalIso } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { connect, newTab, Page } from "./cdp";
import { cdpLikeOf } from "./cdp-like-adapter";
import { captureFullPage, readPageMetrics } from "./full-page";
import { type SettleOptions, settlePage } from "./settle";
import { closeTab, listTabs } from "./tabs";

const { log } = logger.scoped("chrome-devtools:archive");

const LOAD_TIMEOUT_MS = 30_000;
const READ_TIMEOUT_MS = 30_000;
const SLUG_MAX = 80;
const TAB_GONE_MS = 3000;
const TAB_POLL_MS = 200;

export interface ArchiveMeta {
    url: string;
    finalUrl: string;
    status: number | null;
    title: string;
    /** ISO time with offset. */
    capturedAt: string;
    width: number;
    height: number;
    segments: number;
    imagesNotLoaded: number;
    notes: string[];
}

export type ArchivePageOptions = SettleOptions & {
    /** Default true. False skips page.png. */
    image?: boolean;
    /** Opens this URL in the tab first, which also gives the HTTP status. Without it the tab is saved as it is. */
    url?: string;
    /** CSS px; the image ends there. */
    maxHeight?: number;
};

export type ArchiveRow =
    | { ok: true; url: string; slug: string; dir: string; meta: ArchiveMeta }
    | { ok: false; url: string; slug: string; dir: string; error: string };

export interface ArchiveRun {
    out: string;
    readme: string;
    pages: ArchiveRow[];
}

interface PageSigns {
    finalUrl: string;
    title: string;
    captcha: boolean;
    password: boolean;
    textLength: number;
}

/** In the page: where it ended and whether it asks for a login or a bot check. */
function readSigns(): PageSigns {
    const text = document.body ? document.body.innerText : "";
    const frames = Array.from(document.querySelectorAll("iframe"))
        .map((frame) => frame.src)
        .join(" ");
    const captcha =
        /captcha|verify (that )?you are (a )?human|are you a robot|unusual traffic/i.test(text.slice(0, 20_000)) ||
        /captcha|challenges\.cloudflare\.com|turnstile/i.test(frames);
    return {
        finalUrl: location.href,
        title: document.title,
        captcha,
        password: document.querySelector('input[type="password"]') !== null,
        textLength: text.length,
    };
}

function readHtml(): string {
    return document.documentElement.outerHTML;
}

function readText(): string {
    return document.body ? document.body.innerText : "";
}

function plural(count: number, word: string): string {
    return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** The host and the path of a URL in lower case, each run of other characters one hyphen, 80 characters at most. */
export function archiveSlug(url: string): string {
    let base = url;
    try {
        const parsed = new URL(url);
        base = `${parsed.host}${parsed.pathname}`;
    } catch (error) {
        log.debug({ url, error }, "not a URL; the slug comes from the text");
    }

    const slug = base
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, SLUG_MAX)
        .replace(/-+$/, "");
    return slug || "page";
}

/** The slug, or the slug with -2, -3 … when it is taken. Adds the result to `taken`. */
export function uniqueSlug(slug: string, taken: Set<string>): string {
    let candidate = slug;
    for (let n = 2; taken.has(candidate); n++) {
        const suffix = `-${n}`;
        candidate = `${slug.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, "")}${suffix}`;
    }

    taken.add(candidate);
    return candidate;
}

/** A URL without a scheme is an https page. */
export function pageUrl(raw: string): string {
    // `localhost:3000` and `example.com:8443/path` match the scheme pattern too, so a port is looked for first.
    const hostAndPort = /^[^/?#:@\s]+:\d+(?=[/?#]|$)/.test(raw);
    return !hostAndPort && /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
}

function sameAddress(a: string, b: string): boolean {
    const strip = (value: string) => value.replace(/#.*$/, "").replace(/\/+$/, "");
    return strip(a) === strip(b);
}

/** What a reader of the archive must know about the page; the verb reports it and does not get past it. */
function pageNotes(asked: string | undefined, signs: PageSigns, status: number | null): string[] {
    const notes: string[] = [];
    if (status !== null && status >= 400) {
        notes.push(`the page answered HTTP ${status}`);
    }

    const moved = asked !== undefined && !sameAddress(asked, signs.finalUrl);
    const loginAddress = /\/(log-?in|sign-?in|auth|sso|oauth)([/?#._-]|$)/i.test(signs.finalUrl);
    if (moved && loginAddress) {
        notes.push(`a login wall: the page went to ${signs.finalUrl}`);
    } else if (signs.password && signs.textLength < 3000) {
        notes.push("a login wall: the page shows a password field and little else");
    } else if (moved) {
        notes.push(`the page went to ${signs.finalUrl}`);
    }

    if (signs.captcha) {
        notes.push("a captcha or a bot check is on the page");
    }

    return notes;
}

function waitForEvent(cdp: CdpLike, event: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
        const listener = () => {
            clearTimeout(timer);
            cdp.off(event, listener);
            resolve(true);
        };
        const timer = setTimeout(() => {
            cdp.off(event, listener);
            resolve(false);
        }, timeoutMs);
        cdp.on(event, listener);
    });
}

interface DocumentResponse {
    type?: string;
    frameId?: string;
    response?: { status?: number };
}

/**
 * Saves the page in `cdp` into `dir`: page.png (the snap pass, then one full image), page.mhtml, page.html,
 * page.txt and meta.json. With `url` it opens that URL first and reads the HTTP status of the main document.
 */
export async function archivePage(cdp: CdpLike, dir: string, options: ArchivePageOptions = {}): Promise<ArchiveMeta> {
    await mkdir(dir, { recursive: true });
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch((error: unknown) => {
        log.debug({ error }, "no focus emulation; lazy content of a background tab may not load");
    });

    const notes: string[] = [];
    let status: number | null = null;
    if (options.url !== undefined) {
        let mainFrame: string | undefined;
        const responses: DocumentResponse[] = [];
        const onResponse = (params: unknown) => {
            responses.push(params as DocumentResponse);
        };
        cdp.on("Network.responseReceived", onResponse);
        try {
            const loaded = waitForEvent(cdp, "Page.loadEventFired", LOAD_TIMEOUT_MS);
            const navigation = (await cdp.send("Page.navigate", { url: options.url })) as {
                frameId?: string;
                errorText?: string;
            };
            if (navigation.errorText) {
                throw new Error(`${options.url} did not open: ${navigation.errorText}`);
            }

            mainFrame = navigation.frameId;
            if (!(await loaded)) {
                notes.push(`the load event did not come within ${LOAD_TIMEOUT_MS} ms; the page was saved as it was`);
            }
        } finally {
            cdp.off("Network.responseReceived", onResponse);
        }

        const documents = responses.filter(
            (params) => params.type === "Document" && (mainFrame === undefined || params.frameId === mainFrame)
        );
        status = documents.at(-1)?.response?.status ?? null;
        log.debug({ url: options.url, status, documents: documents.length }, "page opened");
    }

    const settle = await settlePage(cdp, { stepPx: options.stepPx, timeoutMs: options.timeoutMs });
    const signs = await callInPage(cdp, readSigns, undefined, { timeoutMs: READ_TIMEOUT_MS });

    let width: number;
    let height: number;
    let segments = 0;
    if (options.image === false) {
        const metrics = await readPageMetrics(cdp);
        width = Math.round(metrics.width * metrics.scale);
        height = Math.round(metrics.height * metrics.scale);
    } else {
        const image = await captureFullPage(cdp, join(dir, "page.png"), { maxHeight: options.maxHeight });
        width = image.width;
        height = image.height;
        segments = image.segments;
        if (image.cutAt !== undefined) {
            notes.push(`the image is cut at ${image.cutAt} px by --max-height`);
        }
    }

    try {
        const snapshot = (await cdp.send(
            "Page.captureSnapshot",
            { format: "mhtml" },
            { timeoutMs: READ_TIMEOUT_MS }
        )) as { data: string };
        await Bun.write(join(dir, "page.mhtml"), snapshot.data);
    } catch (error) {
        notes.push(`page.mhtml was not written: ${error instanceof Error ? error.message : String(error)}`);
    }

    await Bun.write(join(dir, "page.html"), await callInPage(cdp, readHtml, undefined, { timeoutMs: READ_TIMEOUT_MS }));
    await Bun.write(join(dir, "page.txt"), await callInPage(cdp, readText, undefined, { timeoutMs: READ_TIMEOUT_MS }));

    notes.push(...pageNotes(options.url, signs, status));
    if (settle.timedOut) {
        notes.push(`the scroll pass stopped at its ${options.timeoutMs ?? 30_000} ms timeout`);
    }

    if (settle.notLoaded > 0) {
        notes.push(`${settle.notLoaded} of ${plural(settle.images, "image")} did not load`);
    }

    const meta: ArchiveMeta = {
        url: options.url ?? signs.finalUrl,
        finalUrl: signs.finalUrl,
        status,
        title: signs.title,
        capturedAt: formatLocalIso(new Date()),
        width,
        height,
        segments,
        imagesNotLoaded: settle.notLoaded,
        notes,
    };
    await Bun.write(join(dir, "meta.json"), `${SafeJSON.stringify(meta, null, 2)}\n`);
    log.debug({ dir, width, height, segments, notes }, "page archived");
    return meta;
}

function readmeOf(run: Omit<ArchiveRun, "readme">, writtenAt: Date): string {
    const lines = [
        "# Page archive",
        "",
        `Written ${formatLocalIso(writtenAt).slice(0, 16).replace("T", " ")} by \`${toolCommand("chrome-devtools archive")}\`. One folder per page with page.png, page.mhtml, page.html, page.txt and meta.json.`,
        "",
    ];
    for (const row of run.pages) {
        if (!row.ok) {
            lines.push(`- failed: ${row.url} (${row.slug}): ${row.error}`);
            continue;
        }

        const { meta } = row;
        const status = meta.status === null ? "HTTP status not seen" : `HTTP ${meta.status}`;
        const image =
            meta.segments > 0 ? `${meta.width} x ${meta.height} px, ${plural(meta.segments, "segment")}` : "no image";
        lines.push(
            `- [${row.slug}](${row.slug}/meta.json): ${meta.title || "(no title)"}, ${status}, ${image}. ${meta.url}`
        );
        for (const note of meta.notes) {
            lines.push(`  - note: ${note}`);
        }
    }

    return `${lines.join("\n")}\n`;
}

/** Target.closeTarget answers before the tab leaves the target list; wait until it has, or the deadline passes. */
async function waitForTabGone(port: number, id: string): Promise<boolean> {
    const deadline = Date.now() + TAB_GONE_MS;
    while (Date.now() < deadline) {
        if (!(await listTabs(port)).some((tab) => tab.id === id)) {
            return true;
        }

        await Bun.sleep(Math.min(TAB_POLL_MS, Math.max(0, deadline - Date.now())));
    }

    return false;
}

/**
 * Saves each URL in a new tab of the browser on `port`, one page after the other, and closes that tab. A tab that
 * was open before is never navigated or closed. A page that fails does not stop the others; its row says why.
 * A folder that exists already is never written into: the page gets the next free slug.
 */
export async function archiveUrls(
    options: ArchivePageOptions & { port: number; urls: string[]; out: string }
): Promise<ArchiveRun> {
    const { port, urls, out, ...pageOptions } = options;
    await mkdir(out, { recursive: true });
    const taken = new Set(await readdir(out));
    const before = (await listTabs(port)).map((tab) => tab.id);
    const pages: ArchiveRow[] = [];
    for (const raw of urls) {
        const url = pageUrl(raw);
        const slug = uniqueSlug(archiveSlug(url), taken);
        const dir = join(out, slug);
        let tab: string | undefined;
        let page: Page | undefined;
        try {
            const target = await newTab(port, "about:blank");
            tab = target.id;
            page = new Page(connect(target, port), target);
            const meta = await archivePage(cdpLikeOf(page), dir, { ...pageOptions, url });
            pages.push({ ok: true, url, slug, dir, meta });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log.warn({ url, dir, error }, "page not archived");
            pages.push({ ok: false, url, slug, dir, error: message });
        } finally {
            page?.close();
            if (tab !== undefined) {
                await closeTab(port, tab).catch((error: unknown) =>
                    log.warn({ tab, error }, "the archive tab did not close")
                );
                try {
                    if (!(await waitForTabGone(port, tab))) {
                        log.warn({ tab, waitedMs: TAB_GONE_MS }, "the archive tab is still listed after closing");
                    }
                } catch (error) {
                    log.warn({ tab, error }, "could not check that the archive tab closed");
                }
            }
        }
    }

    try {
        const after = (await listTabs(port)).map((tab) => tab.id);
        if (after.length !== before.length || after.some((id) => !before.includes(id))) {
            log.warn({ before: before.length, after: after.length }, "the tab list changed during the archive run");
        }
    } catch (error) {
        log.warn({ error }, "could not compare the tab list after the archive run");
    }

    const readme = join(out, "README.md");
    await Bun.write(readme, readmeOf({ out, pages }, new Date()));
    return { out, readme, pages };
}
