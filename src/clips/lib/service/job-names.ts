import { basename, isAbsolute } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import type { CLIP_PLATFORMS } from "../channels";
import { knownClip } from "../clip";
import { clipName, nameOfId } from "../clip-name";
import { runOf } from "../prepare/follow";
import { sourceOfClip } from "../prepare/source";
import { listPrepareFiles, readPrepareFile } from "../prepare/state";
import { SITE_NAMES } from "../publishers/site-names";
import { readRecording } from "../recording";
import { type SourceSite, vodKey, vodSourceOf } from "../sites";
import { streamTitle } from "../stream-title";
import type { SavedJob } from "./job-store";

/** What a person reads for a job: the name of a clip, a stream or a folder, and never an id, a path or an address. */

const SITES: Record<SourceSite, string> = { twitch: "Twitch", kick: "Kick", youtube: "YouTube" };
const OWN_CLIP = sourceOfClip("");

const siteOf = (id: string) => Object.entries(SITES).find(([site]) => id.startsWith(`${site}-`))?.[1];

function idOfUrl(url: string): string | null {
    try {
        return vodKey(vodSourceOf(url));
    } catch (error) {
        logger.debug({ error }, "[clips] a job for an address that is no recording");
        return null;
    }
}

/** `"Chill"`, or "a stream on Kick" as long as nobody knows its title. */
export function streamName(idOrUrl: string): string {
    const id = idOrUrl.includes("://") ? idOfUrl(idOrUrl) : idOrUrl;
    const title = id ? readRecording(id)?.title : null;

    if (title) {
        return `"${streamTitle(title)}"`;
    }

    const site = id ? siteOf(id) : null;
    return site ? `a stream on ${site}` : "a stream";
}

/** What clips are made from: `Clips of "Chill"`, `The clip "The bridge"`. */
export function prepareName(source: string): string {
    if (source.startsWith(OWN_CLIP)) {
        const clip = knownClip(source.slice(OWN_CLIP.length));
        return clip ? `The clip "${clipName(clip).text}"` : "A clip";
    }

    if (isAbsolute(source) || source.startsWith("~")) {
        return `The folder "${basename(source)}"`;
    }

    if (source.includes("://")) {
        const known = listPrepareFiles().find((file) => file.source.from === source);
        return `Clips of ${known ? `"${streamTitle(known.source.title)}"` : streamName(source)}`;
    }

    return `Clips of ${source}`;
}

/** Loaded before anybody asks for them, so that the ends of a clip can be moved at once. */
export const aheadName = (clipId: string): string => `More of ${nameOfId(clipId) ?? "a clip"}`;

/** "The bridge to TikTok" */
export const postName = (clipId: string, platform: (typeof CLIP_PLATFORMS)[number]): string =>
    `${nameOfId(clipId) ?? "A clip"} to ${SITE_NAMES[platform]}`;

const sourceOf = ({ params }: Pick<SavedJob, "params">): string | null => {
    const { request } = params;
    const source = typeof request === "object" && request !== null && "source" in request ? request.source : null;
    return typeof source === "string" ? source : null;
};

/** A job of an older version was saved with the raw source in its name, or with the title of the whole stream. */
export function jobName(saved: Pick<SavedJob, "job" | "params">): string {
    if (saved.job.kind === "clip.ahead" && saved.job.target.clipId) {
        return aheadName(saved.job.target.clipId);
    }

    const source = saved.job.kind === "prepare" ? sourceOf(saved) : null;
    return source && saved.job.label === `Clips of ${source}` ? prepareName(source) : saved.job.label;
}

const plural = (count: number) => `${count} ${count === 1 ? "clip" : "clips"}`;
const sentence = (text: string) => (/[.!?]$/u.test(text) ? text : `${text}.`);

/** What came of a preparation that ended well, also when that is nothing; null for every other job. */
export function whatCame({ job }: Pick<SavedJob, "job">): string | null {
    const file = job.kind === "prepare" && job.state === "done" ? readPrepareFile(job.result?.vodId ?? "") : undefined;

    if (!file) {
        return null;
    }

    const { clips, ready, failed } = runOf(file);

    if (file.source.kind === "clip") {
        return ready > 0 ? "It is ready to look at." : "It could not be made.";
    }

    if (clips === 0) {
        return file.source.kind === "folder"
            ? "There is no clip in this folder that the app can read."
            : file.asked.count === 0
              ? "Its moments are found."
              : sentence(file.note ?? "Nothing in it stood out, so no clip was made");
    }

    const made = `${plural(ready)} ${ready === 1 ? "is" : "are"} ready to look at.`;
    return failed > 0 ? `${made} ${plural(failed)} could not be made.` : made;
}
