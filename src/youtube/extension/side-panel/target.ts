import type { PageKind } from "@ext/placement";

/**
 * What the injected side panel is currently attached to. Computed by the
 * content script from the URL: a `/watch` or `/shorts/<id>` page yields a
 * video target, a channel page (`/@handle`, `/channel/<id>`, `/c/<name>`)
 * yields a channel target whose handle may be null when it can't be resolved
 * from the URL alone.
 */
export type PanelTarget =
    | { kind: "video"; videoId: string }
    | { kind: "channel"; handle: string | null }
    | { kind: "playlist"; listId: string };

/** What page the address is; `/live/<id>` is a watch page, `/embed/` is left alone. */
export function pageKindFor(pathname: string): PageKind {
    if (pathname === "/watch" || /^\/live\/[^/?#]+/.test(pathname)) {
        return "watch";
    }

    if (/^\/shorts\/[^/?#]+/.test(pathname)) {
        return "shorts";
    }

    if (pathname === "/playlist") {
        return "playlist";
    }

    return /^\/(@[^/]+|channel\/[^/]+|c\/[^/]+)/.test(pathname) ? "channel" : "other";
}

/** The thing the panel is about, or null when the page has none. `canonical` is the page's canonical link. */
export function resolvePanelTarget(href: string, canonical: string | null): PanelTarget | null {
    const url = new URL(href);
    const kind = pageKindFor(url.pathname);

    if (kind === "watch" || kind === "shorts") {
        const fromPath = url.pathname.match(/^\/(?:shorts|live)\/([^/?#]+)/)?.[1];
        const videoId = fromPath ? decodeURIComponent(fromPath) : url.searchParams.get("v");
        return videoId ? { kind: "video", videoId } : null;
    }

    if (kind === "playlist") {
        const listId = url.searchParams.get("list");
        return listId ? { kind: "playlist", listId } : null;
    }

    if (kind === "channel") {
        // /channel/<id> and /c/<name> don't carry the @handle; YouTube's canonical link does.
        const fromPath = url.pathname.match(/^\/(@[^/?#]+)/)?.[1];
        const handle = fromPath ?? canonical?.match(/youtube\.com\/(@[^/?#]+)/)?.[1];
        return { kind: "channel", handle: handle ? decodeURIComponent(handle) : null };
    }

    return null;
}
