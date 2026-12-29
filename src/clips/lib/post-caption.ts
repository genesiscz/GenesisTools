import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { stricter } from "./audience/levels";
import { audienceOf, cleanTitle } from "./audience/title";
import type { ClipChannel } from "./channels";
import type { Clip } from "./clip";
import { readPostChoice } from "./post-choice";
import { readProfile } from "./profiles";
import { type Platform, suggestedCaption } from "./rules-check";
import { profilesDir } from "./settings";
import { readTitles } from "./titles";

const linksSchema = z.object({
    mainPlatform: z.string().optional(),
    platforms: z.array(z.object({ platform: z.string(), url: z.string().url() })).default([]),
});

/** The streamer's own channel as the profile knows it: the main platform, else the first. */
function channelUrl(dir: string, slug: string): string | null {
    const path = join(dir, `${slug}.json`);

    if (!existsSync(path)) {
        return null;
    }

    const parsed = linksSchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));

    if (!parsed.success) {
        return null;
    }

    const { mainPlatform, platforms } = parsed.data;
    return (platforms.find((item) => item.platform === mainPlatform) ?? platforms[0])?.url ?? null;
}

export interface PostCaption {
    /** What a person copies under the video. */
    caption: string;
    title: string | null;
    credit: string | null;
    tags: string[];
    /** What is missing, so that nobody posts without it. */
    notes: string[];
}

/** Made only from saved data: the title, the streamer's link, and the tags the programme demands. No model. */
export async function postCaption(input: {
    clip: Clip;
    channel: ClipChannel;
    platform: Platform | null;
    /** A title that he gives and that is not saved yet. */
    title?: string;
}): Promise<PostCaption> {
    const { clip, channel, platform } = input;
    const notes: string[] = [];
    const slug = channel.scope.kind === "streamer" ? channel.scope.slug : clip.streamer;
    const dir = await profilesDir();
    const profile = dir && slug ? readProfile(dir, slug) : null;
    const made = readTitles(clip.movie)?.title?.text;
    const { audience } = channel.accounts.find((account) => account.platform === platform) ?? {};
    const level = audience ? stricter(audienceOf(clip), audience) : audienceOf(clip);
    // What he wrote himself is his; what a model wrote follows the level of the clip, or of the account.
    const typed = input.title === undefined ? readPostChoice(clip.movie).title : input.title.trim() || null;
    const title = typed ?? (made === undefined ? null : cleanTitle(clip, made, level));

    if (!title) {
        notes.push("No title is saved. Write one, or ask Claude for titles first.");
    }

    // The recording's link is the fallback: it shows where the moment comes from.
    const url = (dir && slug ? channelUrl(dir, slug) : null) ?? clip.source.url;
    const name = profile?.name ?? slug;
    // X charges more than ten times as much for a post with a link, so no link is added there.
    const linked = platform === "x" ? null : url;
    const credit = name ? (linked ? `${name}: ${linked}` : name) : linked;

    if (!credit) {
        notes.push("The clip names no streamer and no source link, so there is no credit line.");
    }

    if (!profile?.rules) {
        notes.push("No programme rules are known, so no tag or hashtag is added.");
    }

    const tags = suggestedCaption(profile, platform).split(" ").filter(Boolean);
    // YouTube has a field of its own for the title, so the description does not repeat it.
    const heading = platform === "youtube" ? null : title;
    const caption = [heading, credit, tags.join(" ")].filter((part): part is string => Boolean(part)).join("\n\n");
    return { caption, title, credit, tags, notes };
}
