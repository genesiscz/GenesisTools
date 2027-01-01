import { hashOf } from "@genesiscz/utils/ai/media/order";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { readResponseTextBounded } from "@genesiscz/utils/http/checked-response";
import { htmlToText, titleOfHtml } from "@genesiscz/utils/markdown/html-to-text";
import { loadSignal } from "@genesiscz/utils/process/child-scope";
import { changeScript } from "./orders";
import { folded } from "./spelling";
import { keepSourceText, readVideo, sourceText } from "./store";
import type { Fact, StudioVideo } from "./types";

const LEAST_TEXT = 200;
const MOST_BYTES = 8_000_000;
/** An ending of two parts, as in "bbc.co.uk": the name of the site is the part before it. */
const TWO_PARTS = /^(co|com|org|net|gov|ac|edu)$/;

/** The site that stands behind an address. Two pages of one publisher are one source, whatever is in front of the name. */
export function siteOf(url: string): string {
    const parts = new URL(url).hostname.split(".");
    const wide = parts.length > 2 && (parts.at(-1)?.length ?? 0) === 2 && TWO_PARTS.test(parts.at(-2) ?? "");
    return parts.slice(wide ? -3 : -2).join(".");
}

export type LoadPage = (url: string, signal?: AbortSignal) => Promise<{ html: string; url: string }>;

export const loadPage: LoadPage = async (url, signal) => {
    const answer = await fetch(url, {
        headers: { "user-agent": "Mozilla/5.0 (compatible; source-reader)", accept: "text/html,text/plain" },
        signal: loadSignal(signal, 30_000),
    });

    if (!answer.ok) {
        throw new Error(`${url} answers HTTP ${answer.status}. Open it yourself, or take another source.`);
    }

    const type = answer.headers.get("content-type") ?? "";

    if (!/text\/|html|xml/i.test(type)) {
        throw new Error(`${url} is ${type || "no text"}. Only a page with text can be a source for now.`);
    }

    const html = await readResponseTextBounded({ response: answer, maxBytes: MOST_BYTES }).catch((error) => {
        throw new Error(`${url} could not be taken as a source. ${error instanceof Error ? error.message : error}`);
    });

    return { html, url: answer.url || url };
};

const nextId = (letter: string, used: ReadonlyArray<{ id: string }>) => {
    const numbers = used.map(({ id }) => Number(id.slice(letter.length))).filter(Number.isFinite);
    return `${letter}${Math.max(0, ...numbers) + 1}`;
};

/** Loads the page itself and keeps its words, so that a quote is looked up in what the page says and not in a memory. */
export async function addSource({
    videoId,
    url,
    load = loadPage,
    signal,
}: {
    videoId: string;
    url: string;
    load?: LoadPage;
    signal?: AbortSignal;
}): Promise<{ video: StudioVideo; id: string; text: string }> {
    if (!/^https?:\/\//.test(url)) {
        throw new Error(`"${url}" is no address of a page`);
    }

    readVideo(videoId);
    const page = await load(url, signal);
    const text = htmlToText(page.html);

    if (text.length < LEAST_TEXT) {
        throw new Error(
            `${url} has only ${text.length} characters of text. It may need a browser, so it cannot be a source.`
        );
    }

    const sha = hashOf(text);
    keepSourceText(videoId, sha, text);
    let id = "";
    const video = await changeScript(videoId, {
        change: (now) => {
            const known = now.sources.find((source) => source.url === page.url);
            id = known?.id ?? nextId("s", now.sources);
            const source = {
                id,
                url: page.url,
                title: titleOfHtml(page.html) ?? siteOf(page.url),
                site: siteOf(page.url),
                sha,
                readAt: new Date().toISOString(),
            };
            return {
                ...now,
                sources: known ? now.sources.map((item) => (item.id === id ? source : item)) : [...now.sources, source],
            };
        },
    });
    return { video, id, text };
}

/** One row of the fact sheet. A quote that the source does not hold is refused here already, with the nearest place. */
export async function addFact({
    videoId,
    says,
    source,
    quote,
    id,
}: {
    videoId: string;
    says: string;
    source: string;
    quote: string;
    id?: string;
}): Promise<{ video: StudioVideo; fact: Fact }> {
    const from = readVideo(videoId).sources.find((item) => item.id === source);

    if (!from) {
        throw new Error(
            `No source ${source} in this video. Add the page first: ${toolCommand("clips studio source")} ${videoId} <url>`
        );
    }

    const text = folded(sourceText(videoId, from.sha));

    if (!text.includes(folded(quote))) {
        const start = folded(quote).split(" ").slice(0, 3).join(" ");
        const at = text.indexOf(start);
        throw new Error(
            `The page does not say this word for word.${at < 0 ? "" : ` It says: "${text.slice(at, at + 220)}"`}`
        );
    }

    let fact: Fact = { id: id ?? "", says, source, quote };
    const video = await changeScript(videoId, {
        change: (now) => {
            fact = { ...fact, id: id ?? nextId("f", now.facts) };
            return { ...now, facts: [...now.facts.filter((item) => item.id !== fact.id), fact] };
        },
    });
    return { video, fact };
}
