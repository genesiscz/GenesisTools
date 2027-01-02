import { existsSync, statSync } from "node:fs";
import { missingLayerSentence, missingLayers } from "@genesiscz/utils/recording-editor/layer-files";
import { projectPathFor, readProject } from "@genesiscz/utils/recording-editor/project";
import { stillHeard } from "./audience/still-heard";
import { sayOfApp } from "./audience/title";
import type { ClipChannel } from "./channels";
import { type Clip, listClips, movieGone } from "./clip";
import { dangerOfClip } from "./danger";
import { readLost } from "./movie-back";
import { clipDir } from "./paths";
import { readProfile, type StreamerProfile } from "./profiles";
import { listPublications } from "./publishers/publications";
import { type CheckResult, checkClip, type Platform, suggestedCaption } from "./rules-check";
import { readScreenTexts } from "./screen-text";
import { profilesDir } from "./settings";

/** The clip a movie belongs to: its own movie, or a file inside its folder (an export). */
export function clipOfPath(movie: string): Clip | null {
    return listClips().find((clip) => clip.movie === movie || movie.startsWith(`${clipDir(clip.id)}/`)) ?? null;
}

async function profileOf(slug: string | null): Promise<StreamerProfile | null> {
    const dir = await profilesDir();
    return dir && slug ? readProfile(dir, slug) : null;
}

/** The rude words of a post, for the person who decides: in its text, and in the voice against the level of the clip. */
async function rudeIn({
    clip,
    caption,
    platform,
    slug,
}: {
    clip: Clip | null;
    caption: string;
    platform: Platform | null;
    slug: string | null;
}): Promise<string[]> {
    const text = sayOfApp(caption, { app: platform, streamer: slug });
    const heard = clip && !movieGone(clip) ? await stillHeard(clip) : [];
    const danger = clip && !movieGone(clip) ? dangerOfClip(clip) : null;
    return [...(danger ? [danger.say] : []), ...(text ? [text] : []), ...heard];
}

/** The pictures over the clip that somebody moved or deleted after they were put there. */
function goneIn(movie: string): string[] {
    const path = projectPathFor(movie);
    return existsSync(path) ? missingLayers(readProject(path)).map(missingLayerSentence) : [];
}

let lastRead: { key: string; texts: string[] } | null = null;

/** Reading the picture is slow, and a person who changes the caption asks about the same movie again and again. */
async function screenTextsOf(movie: string, signal?: AbortSignal): Promise<string[]> {
    const { mtimeMs, size } = statSync(movie);
    const key = `${movie} ${mtimeMs} ${size}`;

    if (lastRead?.key !== key) {
        lastRead = { key, texts: await readScreenTexts(movie, signal) };
    }

    return lastRead.texts;
}
export interface MovieCheck extends CheckResult {
    suggestedCaption: string;
    movie: string;
    channel: string;
    streamer: string | null;
}

/** An export against the programme rules of its streamer, as `tools clips check` and the window ask for it. */
export async function checkMovie({
    movie,
    channel,
    platform,
    caption,
    streamer,
    signal,
}: {
    movie: string;
    channel: ClipChannel;
    platform: Platform | null;
    caption: string;
    /** Overrides the channel's and the clip's streamer. */
    streamer?: string;
    signal?: AbortSignal;
}): Promise<MovieCheck> {
    const clip = clipOfPath(movie);
    const slug = streamer ?? (channel.scope.kind === "streamer" ? channel.scope.slug : clip?.streamer) ?? null;
    const profile = await profileOf(slug);
    const screenTexts = (profile?.rules?.onScreen.length ?? 0) > 0 ? await screenTextsOf(movie, signal) : null;
    const lost = clip && !movieGone(clip) ? await readLost(clip, signal) : null;
    const result = checkClip({
        lost: lost?.say ?? null,
        gone: clip ? goneIn(clip.movie) : [],
        rude: await rudeIn({ clip, caption, platform, slug }),
        profile,
        channel,
        platform,
        caption,
        screenTexts,
        clipId: clip?.id ?? null,
        publications: listPublications(),
    });
    return {
        ...result,
        suggestedCaption: suggestedCaption(profile, platform),
        movie,
        channel: channel.id,
        streamer: slug,
    };
}
