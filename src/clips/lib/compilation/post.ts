import { type Audience, stricter } from "../audience/levels";
import { audienceOf, cleanTitle } from "../audience/title";
import { type Clip, knownClip } from "../clip";
import { clipName, nameOf, streamerName } from "../clip-name";
import { hookIn } from "../hook";
import { readProposals } from "../proposals";
import { firstSentence } from "./first-sentence";
import { type PartPlan, planParts } from "./parts";
import { linesBeside, spokenLines } from "./sound";
import { readCompilation } from "./store";
import type { Compilation } from "./types";
import { chaptersNow } from "./view";

/**
 * The title and the text of the post of a video. No model is asked: they are made of what exists, the hooks of the
 * clips, their names and the first sentences that are said, then the chapters and a credit line for each streamer.
 */

export const POST_SOURCE =
    "Made from the hooks, the names and the first sentences of the clips. No model is asked: change any word of it.";

/** YouTube takes 100 characters of a title. */
const MOST_TITLE = 100;
const MOST_TITLES = 6;
/** Sentences over the chapters. */
const MOST_INTRO = 3;
const UNNAMED = "New compilation";

export interface VideoPost {
    title: string;
    titles: string[];
    text: string;
    /** As made, without what a person wrote: "Back to the made one". */
    made: { title: string; text: string };
    saved: boolean;
    chapters: string;
    credits: string[];
    /** What each entry is about in a few words, for the pictures. */
    ofEntry: Map<string, string>;
}

/** What one clip offers to the title and the text. */
export interface ClipWords {
    hook: string | null;
    name: string | null;
    said: string | null;
    streamer: string | null;
    url: string | null;
}

/** YouTube takes no < or > in a title and in a description. */
const clean = (text: string): string => text.replace(/[<>]/gu, "").replace(/\s+/gu, " ").trim();
const short = (text: string, most: number): string => {
    if (text.length <= most) {
        return text;
    }

    // -1 is a title of one long word: it is cut where the limit is.
    const space = text.lastIndexOf(" ", most - 1);
    return `${text.slice(0, space > 0 ? space : most - 1).trim()}…`;
};

function unique(texts: ReadonlyArray<string | null>, language: string): string[] {
    const seen = new Map<string, string>();

    for (const text of texts) {
        const said = text && clean(text);
        const key = said?.toLocaleLowerCase(language);

        if (said && key && !seen.has(key)) {
            seen.set(key, said);
        }
    }

    return [...seen.values()];
}

/** Pure: the title choices and the text from what the clips say. */
export function writePost(
    { title, language }: { title: string; language: string },
    words: readonly ClipWords[],
    chapters: string
): Omit<VideoPost, "title" | "saved" | "made" | "text" | "ofEntry"> & { madeText: string } {
    const own = title === UNNAMED || title.trim() === "" ? null : title;
    const titles = unique(
        [own, ...words.map((w) => w.hook), ...words.map((w) => w.name), ...words.map((w) => w.said)],
        language
    )
        .map((text) => short(text, MOST_TITLE))
        .slice(0, MOST_TITLES);
    const credits = unique(
        words.map(({ streamer }) => streamer),
        language
    ).map((streamer) => {
        const url = words.find((w) => w.streamer === streamer && w.url)?.url;
        return url ? `${streamer}: ${url}` : streamer;
    });
    const intro = unique(
        words.map((w) => w.hook ?? w.said ?? w.name),
        language
    ).slice(0, MOST_INTRO);
    const madeText = [intro.join("\n"), chapters, credits.length > 0 ? `Clips from:\n${credits.join("\n")}` : ""]
        .filter(Boolean)
        .join("\n\n");
    // Nothing to offer: a title of only < and > leaves nothing after cleaning, so it is cleaned here too.
    const fallback = short(clean(title) || "Video", MOST_TITLE);
    return { titles: titles.length > 0 ? titles : [fallback], chapters, credits, madeText };
}

/** What is made is made for the viewers of the video: a rude word that its level keeps out of a title is not in it. */
function levelsOf({ audience, entries }: Compilation, atLeast?: Audience) {
    const levelOf = (clip: Clip) => {
        const own = audience ?? audienceOf(clip);
        return atLeast ? stricter(own, atLeast) : own;
    };
    const clips = entries.flatMap(({ clipId }) => knownClip(clipId) ?? []);
    return { levelOf, whole: clips.map(levelOf).reduce(stricter, atLeast ?? audience ?? "raw") };
}

function wordsOfPart({ clip, plays, edit }: PartPlan, levelOf: (clip: Clip) => Audience): ClipWords {
    if (!clip) {
        return { hook: null, name: null, said: null, streamer: null, url: null };
    }

    const language = clip.language ?? "en";
    const hook = edit ? hookIn(edit, readProposals(clip.movie)?.proposals ?? [])?.text : null;
    const lines = edit ? spokenLines([{ fromSec: 0, plays, lines: linesBeside(edit.source.video) }]) : [];
    const said = lines
        .slice(0, 4)
        .map(({ text }) => text.trim())
        .join(" ");
    const forViewers = (text: string) => cleanTitle(clip, text, levelOf(clip));
    return {
        hook: hook ? forViewers(hook) : null,
        name: clipName(clip).from === "time" ? null : forViewers(firstSentence(nameOf(clip), language)),
        said: said ? forViewers(firstSentence(said, language)) : null,
        streamer: clip.streamer ? streamerName(clip.streamer) : null,
        url: clip.source.url,
    };
}

function languageOf(compilation: Compilation): string {
    return knownClip(compilation.entries[0]?.clipId ?? "")?.language ?? "en";
}

/** The post of a video as it stands: what a person saved, else what is made. `atLeast`: the level of the account. */
export async function videoPost(id: string, atLeast?: Audience): Promise<VideoPost> {
    const compilation = readCompilation(id);
    const plans = await planParts(compilation);
    const { levelOf, whole } = levelsOf(compilation, atLeast);
    const language = languageOf(compilation);
    const chapters = cleanTitle({ streamer: null, language }, (await chaptersNow(id)).text, whole);
    const clips = plans.map((plan) => wordsOfPart(plan, levelOf));
    const { titles, credits, madeText } = writePost({ title: compilation.title, language }, clips, chapters);
    const ofEntry = new Map(
        plans.flatMap(({ entry }, index) => {
            const words = clips[index]?.hook ?? clips[index]?.name ?? clips[index]?.said;
            return words ? [[entry.id, words] as const] : [];
        })
    );
    const made = { title: titles[0] ?? compilation.title, text: madeText };
    const saved = compilation.post;
    return {
        ...{ titles, chapters, credits, made, saved: saved !== null, ofEntry },
        title: saved?.title || made.title,
        text: saved?.text || made.text,
    };
}

/** For the post of the clip that a video made: its title and its text, or null when the clip is not a video. */
export async function postOfVideoClip(
    { origin }: Pick<Clip, "origin">,
    atLeast?: Audience
): Promise<{ title: string; text: string } | null> {
    if (origin?.kind !== "compilation") {
        return null;
    }

    const { title, text } = await videoPost(origin.compilation, atLeast);
    return { title, text };
}
