import { fetchWithCheckedRedirects, readResponseTextBounded } from "@genesiscz/utils/http/checked-response";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { z } from "zod";
import { requireRemoteHttpsUrl } from "../clips/files";
import type { ChannelLink, FailedSource } from "./types";

const REQUEST_TIMEOUT_MS = 30_000;
/** A YouTube channel page is about 1 MB. */
const MAX_BYTES = 16 * 1024 * 1024;
const BROWSER_USER_AGENT =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

export class SourceError extends Error {
    constructor(
        message: string,
        readonly status: number
    ) {
        super(message);
        this.name = "SourceError";
    }
}

export async function fetchSourceText({
    url,
    headers,
    signal,
}: {
    url: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
}): Promise<string> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    logger.debug({ url }, "Channel source request");
    const { response } = await fetchWithCheckedRedirects({
        url,
        init: {
            headers: { "user-agent": BROWSER_USER_AGENT, ...headers },
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
        validate: (value) => {
            requireRemoteHttpsUrl(value, "channel source");
        },
    });
    const text = await readResponseTextBounded({
        response,
        maxBytes: response.ok ? MAX_BYTES : 512,
        truncate: !response.ok,
    });

    if (!response.ok) {
        throw new SourceError(`${new URL(url).hostname} answered HTTP ${response.status}`, response.status);
    }

    return text;
}

export async function fetchSourceJson<T>({
    schema,
    ...request
}: {
    url: string;
    schema: z.ZodType<T>;
    headers?: Record<string, string>;
    signal?: AbortSignal;
}): Promise<T> {
    const parsed = schema.safeParse(SafeJSON.parse(await fetchSourceText(request), { strict: true }));

    if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new SourceError(
            `${new URL(request.url).hostname}'s answer changed shape: ${issue?.path.join(".")} ${issue?.message}`,
            200
        );
    }

    return parsed.data;
}

/** Reads one source of a profile. A failure is named in `failed` and leaves `fallback`, so the other sources still count. */
export async function readSource<T>({
    failed,
    source,
    fallback,
    read,
    signal,
}: {
    failed: FailedSource[];
    source: string;
    fallback: T;
    read: () => Promise<T>;
    signal?: AbortSignal;
}): Promise<T> {
    try {
        return await read();
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, source }, "Channel source failed");
        failed.push({ source, error: error instanceof Error ? error.message : String(error) });
        return fallback;
    }
}

/** A URL up to the first `)` that it did not open itself: `Guide_(part_1)` keeps its own, a Markdown `(url)` does not. */
function balancedUrl(url: string): string {
    let open = 0;

    for (let i = 0; i < url.length; i++) {
        if (url[i] === "(") {
            open++;
        } else if (url[i] === ")" && open-- === 0) {
            return url.slice(0, i);
        }
    }

    return url;
}

/** The link behind a panel and the ones in its text. */
export function panelLinks(panel: { title: string; text: string; link: string | null }): ChannelLink[] {
    const urls = [panel.link, ...[...panel.text.matchAll(/https?:\/\/[^\s\]]+/g)].map(([url]) => balancedUrl(url))];
    return urls.flatMap((url) => (url ? [{ from: "panel" as const, label: panel.title || "panel", url }] : []));
}

/** Web links only, each URL once. */
export function uniqueLinks(links: ChannelLink[]): ChannelLink[] {
    const seen = new Set<string>();
    return links.filter(({ url }) => {
        if (!/^https?:\/\//.test(url) || seen.has(url)) {
            return false;
        }

        seen.add(url);
        return true;
    });
}
