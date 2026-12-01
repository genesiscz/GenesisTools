import { defineSourceType } from "@app/bazar/lib/pipeline/define";
import type { TransportChoice, TransportName } from "@app/fetch/lib/types";

export interface UrlRequest {
    url: string;
    headers?: Record<string, string>;
}

export interface TextPage {
    /** The address after redirects. */
    url: string;
    status: number;
    contentType: string | null;
    /** Header names lower-cased. */
    headers: Record<string, string>;
    body: string;
    via: TransportName | "webview";
}

/** GETs each URL in order through the source's paced client. Says nothing about completeness. */
export const httpGet = defineSourceType(
    { kind: "http-get", describe: "GET each URL through the paced Fetcher (plain, chrome or auto)" },
    (step) => (opts: { transport: TransportChoice; maxBytes?: number }) =>
        step<readonly UrlRequest[], TextPage[]>(async (requests, ctx) => {
            const pages: TextPage[] = [];

            for (const request of requests) {
                const page = await ctx.http.get({
                    url: request.url,
                    headers: request.headers,
                    transport: opts.transport,
                    maxBytes: opts.maxBytes,
                });
                pages.push({
                    url: page.url,
                    status: page.status,
                    contentType: page.headers["content-type"] ?? null,
                    headers: page.headers,
                    body: page.body,
                    via: page.transport,
                });
            }

            return { data: pages, coverage: { requests: requests.length } };
        })
);
