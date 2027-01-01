import type { LICENCES } from "../types";

export type Licence = (typeof LICENCES)[number];

/** One picture as an archive answers it. `licence` is null when it is none that the Studio knows. */
export interface ArchiveHit {
    title: string;
    author: string | null;
    /** The name of the archive. */
    archive: string;
    /** The page of the picture, where its licence stands. */
    page: string;
    /** The address of the file itself. */
    from: string;
    /** A small picture of it. */
    thumbnail: string;
    licence: Licence | null;
    licenceText: string;
}

/** A free archive of pictures. One file for each, and a row in the table of `index.ts`. */
export interface Archive {
    id: string;
    title: string;
    search(words: string, ask: { signal: AbortSignal; fetch: typeof fetch }): Promise<ArchiveHit[]>;
}

/** No name and no mail in it: an archive needs neither. */
export const USER_AGENT = "GenesisTools";

/** One GET of JSON. A refusal says which archive and what it answered. */
export async function archiveJson(
    title: string,
    url: string,
    { signal, fetch: load }: { signal: AbortSignal; fetch: typeof fetch }
): Promise<unknown> {
    const answer = await load(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" }, signal });

    if (answer.status === 429) {
        throw new Error(`${title} takes no more searches for now. Try again later.`);
    }

    if (!answer.ok) {
        throw new Error(`${title} answered HTTP ${answer.status}.`);
    }

    return answer.json();
}
