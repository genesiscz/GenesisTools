import { drawingNamed } from "./drawings";
import type { StudioScene, StudioVideo } from "./types";

/** The pages that carry the sentences of a video, for the last picture, the description and the check. */

type Script = Pick<StudioVideo, "scenes" | "facts" | "sources">;

/** The sources whose facts stand in a claim, in the order of the list. */
export function citedSources({ scenes, facts, sources }: Script): StudioVideo["sources"] {
    const cited = new Set(scenes.flatMap(({ claims }) => claims.flatMap((claim) => claim.facts)));
    const used = new Set(facts.flatMap(({ id, source }) => (cited.has(id) ? [source] : [])));
    return sources.filter(({ id }) => used.has(id));
}

const MOST_LINES = 4;

/** Their sites as lines of the last picture: "usgs.gov". More than four stand two in a line, so that no page is left out. */
export function sourceNames(video: Script): string[] {
    const sites = [...new Set(citedSources(video).map(({ site }) => site))];
    const inLine = Math.ceil(sites.length / MOST_LINES);
    return Array.from({ length: Math.ceil(sites.length / Math.max(1, inLine)) }, (_, line) =>
        sites.slice(line * inLine, (line + 1) * inLine).join(", ")
    );
}

/** Whether a picture of this sentence names the sources, so that it changes with them. */
export const namesSources = ({ shots }: Pick<StudioScene, "shots">): boolean =>
    shots.some(({ see }) => see.from === "drawing" && drawingNamed(see.drawing).namesSources(see.values));
