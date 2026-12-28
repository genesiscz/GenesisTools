import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { loadSignal } from "@genesiscz/utils/process/child-scope";
import { z } from "zod";
import { siteOf } from "../sources";

const { log } = logger.scoped("clips-studio-writer");

export interface Candidate {
    url: string;
    title: string;
    snippet: string;
}

export interface SearchDriver {
    id: string;
    search(query: string, language: string, signal?: AbortSignal): Promise<Candidate[]>;
}

async function askJson<S extends z.ZodType>(url: string, schema: S, signal?: AbortSignal, headers = {}) {
    const answer = await fetch(url, {
        headers: { "user-agent": "GenesisTools-clips/1.0", accept: "application/json", ...headers },
        signal: loadSignal(signal, 20_000),
    });

    if (!answer.ok) {
        throw new Error(`${new URL(url).hostname} answers HTTP ${answer.status}`);
    }

    return schema.parse(SafeJSON.parse(await answer.text(), { strict: true }));
}

const wikiSchema = z.object({
    query: z.object({ search: z.array(z.object({ title: z.string(), snippet: z.string() })) }).optional(),
});

/** No key and no cost. */
export const wikipedia: SearchDriver = {
    id: "wikipedia",
    async search(query, language, signal) {
        const host = `https://${language.slice(0, 2)}.wikipedia.org`;
        const params = new URLSearchParams({
            action: "query",
            list: "search",
            srsearch: query,
            srlimit: "4",
            format: "json",
        });
        const found = await askJson(`${host}/w/api.php?${params}`, wikiSchema, signal);
        return (found.query?.search ?? []).map(({ title, snippet }) => ({
            url: `${host}/wiki/${encodeURIComponent(title.replaceAll(" ", "_"))}`,
            title,
            snippet: snippet.replace(/<[^>]*>/g, ""),
        }));
    },
};

const braveSchema = z.object({
    web: z
        .object({
            results: z.array(z.object({ url: z.string(), title: z.string(), description: z.string().optional() })),
        })
        .optional(),
});

/** Asked for by name only: its key may be on a plan that charges for each search. */
export const brave: SearchDriver = {
    id: "brave",
    async search(query, _language, signal) {
        const key = env.brave.getKey();

        if (!key) {
            throw new Error("Brave search needs BRAVE_API_KEY");
        }

        const params = new URLSearchParams({ q: query, count: "8", result_filter: "web" });
        const found = await askJson(`https://api.search.brave.com/res/v1/web/search?${params}`, braveSchema, signal, {
            "X-Subscription-Token": key,
        });
        return (found.web?.results ?? []).map(({ url, title, description = "" }) => ({
            url,
            title,
            snippet: description,
        }));
    },
};

export const SEARCH_DRIVERS: Readonly<Record<string, SearchDriver>> = { wikipedia, brave };

/** Never a source: a page that needs a login, and places where anybody writes anything. */
const NEVER =
    /(^|\.)(reddit|quora|pinterest|youtube|youtu|tiktok|facebook|instagram|x|twitter|medium|linkedin|answers|stackexchange|stackoverflow)\./;
const INSTITUTION = /\.(gov|edu|mil|int)(\.[a-z]{2})?$|\.ac\.[a-z]{2}$/;
const KNOWN_INSTITUTIONS =
    /(^|\.)(nasa|noaa|usgs|esa|cern|nih|cdc|who|cas|avcr|muni|cuni|cvut|chmi|geology|whoi|mit|ox|cam)\.[a-z.]+$|museum|muzeum|observator|hvezdar/;
const ENCYCLOPEDIA = /(^|\.)(wikipedia|britannica|nationalgeographic|encyclopedia|wikiskripta)\./;

/** 0 is best; null is never used. */
export function tierOf(url: string): number | null {
    let host: string;

    try {
        const parsed = new URL(url);

        if (!/^https?:$/.test(parsed.protocol)) {
            return null;
        }

        host = parsed.hostname;
    } catch {
        return null;
    }

    if (NEVER.test(host) || /\/(login|signin|account)(\/|$)/i.test(url)) {
        return null;
    }

    if (INSTITUTION.test(host) || KNOWN_INSTITUTIONS.test(host)) {
        return 0;
    }

    return ENCYCLOPEDIA.test(host) ? 1 : /blog|wordpress|blogspot|substack/.test(host) ? 3 : 2;
}

/** Best first, one address once; the second page of a site comes after every first page. */
export function ranked(candidates: readonly Candidate[]): Array<Candidate & { tier: number }> {
    const seen = new Set<string>();
    const sites = new Map<string, number>();
    return candidates
        .flatMap((candidate) => {
            const tier = tierOf(candidate.url);

            if (tier === null || seen.has(candidate.url)) {
                return [];
            }

            seen.add(candidate.url);
            const site = siteOf(candidate.url);
            const nth = sites.get(site) ?? 0;
            sites.set(site, nth + 1);
            return [{ ...candidate, tier, nth }];
        })
        .sort((a, b) => a.nth - b.nth || a.tier - b.tier)
        .map(({ nth: _nth, ...candidate }) => candidate);
}

/** Every driver for every query. A driver that fails loses only its own answers, and is named. */
export async function searchAll({
    drivers,
    queries,
    signal,
}: {
    drivers: readonly SearchDriver[];
    queries: ReadonlyArray<{ text: string; language: string }>;
    signal?: AbortSignal;
}): Promise<{ found: Candidate[]; failed: string[] }> {
    const failed = new Set<string>();
    const answers = await Promise.all(
        drivers.flatMap((driver) =>
            queries.map(async ({ text, language }) => {
                try {
                    return await driver.search(text, language, signal);
                } catch (error) {
                    signal?.throwIfAborted();
                    log.warn({ error, driver: driver.id }, "a search failed");
                    failed.add(`${driver.id}: ${error instanceof Error ? error.message : String(error)}`);
                    return [];
                }
            })
        )
    );
    return { found: answers.flat(), failed: [...failed] };
}
