/** A post named by its id; the handle is known only when the input was a link. */
export interface XRef {
    id: string;
    handle: string | null;
}

/** Hosts that show an X post under X's own path, the embed fixers included. */
const X_HOSTS = ["x.com", "twitter.com", "fxtwitter.com", "vxtwitter.com", "fixupx.com", "fixvx.com"];
const STATUS_PATH = /^\/(?:i\/web|i|([A-Za-z0-9_]{1,20}))\/status(?:es)?\/(\d{1,19})(?:\/|$)/;

export function isXHost(host: string): boolean {
    const name = host.toLowerCase();
    return X_HOSTS.some((known) => name === known || name.endsWith(`.${known}`));
}

/** The post id in a link's path, or null when the link is not a post. */
export function xStatusId(url: URL): string | null {
    return url.pathname.match(/\/status(?:es)?\/(\d+)/)?.[1] ?? null;
}

/** Reads a post id or a post link (x.com, twitter.com and the embed fixers, with or without https://). */
export function parseXRef(input: string): XRef | null {
    const text = input.trim();

    if (/^\d{1,19}$/.test(text)) {
        return { id: text, handle: null };
    }

    let url: URL;

    try {
        url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
        // Not a link at all: the caller says what a post reference looks like.
        return null;
    }

    if (!isXHost(url.hostname)) {
        return null;
    }

    const match = STATUS_PATH.exec(url.pathname);
    return match ? { id: match[2], handle: match[1] ?? null } : null;
}

export function xPostUrl(id: string, handle: string | null = null): string {
    return `https://x.com/${handle ?? "i"}/status/${id}`;
}
