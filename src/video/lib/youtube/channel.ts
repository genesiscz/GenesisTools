import { abortableSleep } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { fetchSourceText, SourceError, uniqueLinks } from "../../channel/source";
import type { ChannelProfile } from "../../channel/types";

/** Answers YouTube's cookie question, which a request from the EU gets instead of the page. */
const CONSENT_COOKIE =
    "SOCS=CAISNQgDEitib3FfaWRlbnRpdHlmcm9udGVuZHVpc2VydmVyXzIwMjMwODI5LjA3X3AxGgJlbiACGgYIgLC_pwY; CONSENT=YES+1";
const CHANNEL_ID = /^UC[\w-]{22}$/;
/** A handle: letters of any script, digits, `_`, `-`, `.` and `·`. */
const HANDLE = /^[\p{L}\p{N}_.·-]+$/u;
/** YouTube allows shorter handles in some scripts, because a letter says more there. */
const HANDLE_LENGTHS = [
    { letters: /[\p{scx=Han}\p{scx=Hangul}]/u, min: 1, max: 10 },
    { letters: /[\p{scx=Ethiopic}\p{scx=Hiragana}\p{scx=Katakana}]/u, min: 2, max: 20 },
];
const OTHER_LENGTHS = { min: 3, max: 30 };

/**
 * A handle of mixed scripts gets the widest range of its scripts: this check only refuses what no script allows, and
 * YouTube answers the rest itself.
 */
function isHandle(handle: string): boolean {
    if (!HANDLE.test(handle)) {
        return false;
    }

    // Digits and punctuation belong to no script.
    const ranges = new Set(
        [...handle.replace(/[\p{N}_.·-]/gu, "")].map(
            (letter) => HANDLE_LENGTHS.find(({ letters }) => letters.test(letter)) ?? OTHER_LENGTHS
        )
    );
    const allowed = ranges.size > 0 ? [...ranges] : [OTHER_LENGTHS];
    const length = [...handle].length;
    return length >= Math.min(...allowed.map(({ min }) => min)) && length <= Math.max(...allowed.map(({ max }) => max));
}

const aboutSchema = z.object({
    description: z.string().nullish(),
    subscriberCountText: z.string().nullish(),
    joinedDateText: z.object({ content: z.string() }).nullish(),
    links: z
        .array(
            z.object({
                channelExternalLinkViewModel: z.object({
                    title: z.object({ content: z.string() }),
                    link: z.object({ content: z.string() }),
                }),
            })
        )
        .nullish(),
});

/** The channel's page, from a handle (with or without `@`), a channel id or a channel URL with or without a tab. */
export function youtubeChannelUrl(input: string): string {
    let name = input.trim();

    if (name.includes("://")) {
        const url = new URL(name);
        const [first = "", second = ""] = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

        if (!/(^|\.)youtube\.com$/i.test(url.hostname)) {
            throw new Error(`"${input}" is not a youtube.com URL`);
        }

        // The two old forms have no handle to turn them into; YouTube redirects them itself.
        if ((first === "user" || first === "c") && /^[\p{L}\p{N}_-]+$/u.test(second)) {
            return `https://www.youtube.com/${first}/${encodeURIComponent(second)}`;
        }

        name = first === "channel" ? second : first.startsWith("@") ? first : "";
    }

    if (CHANNEL_ID.test(name)) {
        return `https://www.youtube.com/channel/${name}`;
    }

    const handle = name.replace(/^@/, "");

    if (!isHandle(handle)) {
        throw new Error(`"${input}" is not a YouTube channel: pass its @handle, its UC… id or its URL`);
    }

    return `https://www.youtube.com/@${encodeURIComponent(handle)}`;
}

/** The first value under `key` anywhere in YouTube's page data, whose nesting changes often. */
function findValue(node: unknown, key: string): unknown {
    if (typeof node !== "object" || node === null) {
        return undefined;
    }

    for (const [name, value] of Object.entries(node)) {
        const found = name === key ? value : findValue(value, key);

        if (found !== undefined) {
            return found;
        }
    }

    return undefined;
}

/** `936K subscribers` as 936000; YouTube rounds to three digits itself. */
export function parseYoutubeCount(text: string): number | null {
    const match = text.replaceAll(",", "").match(/([\d.]+)\s*([KMB])?/i);

    if (!match) {
        return null;
    }

    const factor = { K: 1e3, M: 1e6, B: 1e9 }[(match[2] ?? "").toUpperCase()] ?? 1;
    return Math.round(Number(match[1]) * factor);
}

/** `Joined Dec 1, 2014` as `2014-12-01`. */
export function parseJoinedDay(text: string): string | null {
    const at = Date.parse(`${text.replace(/^Joined\s+/, "")} UTC`);
    return Number.isNaN(at) ? null : new Date(at).toISOString().slice(0, 10);
}

/** YouTube now and then answers a channel page without its "about" panel (seen 2026-12-27), and with it a second later. */
const PAGE_ATTEMPTS = 3;

async function readAboutPage(url: string, signal?: AbortSignal) {
    for (let attempt = 1; ; attempt++) {
        const html = await fetchSourceText({
            url: `${url}/about?hl=en&gl=US`,
            headers: { "accept-language": "en-US,en;q=0.9", accept: "text/html", cookie: CONSENT_COOKIE },
            signal,
        });
        const data = html.match(/var ytInitialData = (\{[\s\S]*?\});<\/script>/)?.[1];
        const page: unknown = data ? SafeJSON.parse(data, { strict: true }) : null;
        const about = aboutSchema.safeParse(findValue(page, "aboutChannelViewModel"));

        if (about.success) {
            return { page, about: about.data };
        }

        logger.debug(
            { url, attempt, bytes: html.length, hasData: Boolean(data), issues: about.error.issues.slice(0, 3) },
            "YouTube channel page without a readable about panel"
        );

        if (attempt === PAGE_ATTEMPTS) {
            throw new Error(
                `${url}: YouTube's page has no readable "about" panel after ${attempt} tries (its shape changed, or it asks for a check)`
            );
        }

        await abortableSleep(1000 * attempt, signal);
    }
}

export async function readYoutubeChannel(input: string, signal?: AbortSignal): Promise<ChannelProfile> {
    const url = youtubeChannelUrl(input);
    let read: Awaited<ReturnType<typeof readAboutPage>>;

    try {
        read = await readAboutPage(url, signal);
    } catch (error) {
        if (error instanceof SourceError && error.status === 404) {
            throw new Error(`YouTube has no channel ${url}`);
        }

        throw error;
    }

    const { page, about } = read;
    const { description, subscriberCountText, joinedDateText, links } = about;
    const metadata = z.object({ title: z.string() }).safeParse(findValue(page, "channelMetadataRenderer"));
    return {
        site: "youtube",
        channel: decodeURIComponent(url.split("/").at(-1) ?? ""),
        url,
        displayName: metadata.success ? metadata.data.title : null,
        description: description || null,
        followers: subscriberCountText ? parseYoutubeCount(subscriberCountText) : null,
        verified: null,
        createdAt: joinedDateText ? parseJoinedDay(joinedDateText.content) : null,
        live: null,
        lastStreamAt: null,
        lastTitle: null,
        avgViewers30d: null,
        hoursStreamed30d: null,
        links: uniqueLinks(
            (links ?? []).map(({ channelExternalLinkViewModel: { title, link } }) => ({
                from: "social",
                label: title.content,
                url: /^https?:/.test(link.content) ? link.content : `https://${link.content}`,
            }))
        ),
        panels: [],
        chatRules: null,
        commands: [],
        failed: [],
        fetchedAt: new Date().toISOString(),
    };
}
