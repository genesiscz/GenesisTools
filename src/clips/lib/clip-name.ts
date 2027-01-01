import { existsSync } from "node:fs";
import { join } from "node:path";
import { formatTimecode } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { projectPathFor, readProject } from "@genesiscz/utils/recording-editor/project";
import { readCandidates } from "./candidates";
import { type Clip, knownClip } from "./clip";
import { readFacts } from "./facts";
import { fileMemory } from "./file-memory";
import { isHeard } from "./heard-words";
import { hookIn } from "./hook";
import { findMoments } from "./moments";
import { candidatesPath, clipDir, factsPathFor, proposalsPathFor, transcriptPathFor } from "./paths";
import { phrasesOf } from "./phrases";
import { postChoicePathFor, readPostChoice } from "./post-choice";
import { readProfile } from "./profiles";
import { readProposals } from "./proposals";
import { readTold, toldPathFor } from "./reader/told";
import { readRecording } from "./recording";
import { saidLines } from "./said";
import { profilesDirNow } from "./settings";
import { streamTitle } from "./stream-title";
import { swearLevel } from "./swears";
import { readTitles, titlesPathFor } from "./titles";

/** The clip of a full video (compilation/build.ts) has this before the id of the video. */
export const VIDEO_CLIP_PREFIX = "compilation-";

/**
 * What a clip is called: in the window, on the command line, in the name of a job and in a post. It is decided here and
 * nowhere else. A cut from a stream comes with the title of the stream, and so does each of its neighbours, so that title
 * names nothing.
 */
export interface ClipName {
    text: string;
    /** post: a person wrote it. title: a model did. own: it came with the clip. line: he says it. time: nothing better is known. */
    from: "post" | "title" | "own" | "hook" | "line" | "time";
}

const MOST_CLIPS = 700;
const names = fileMemory<ClipName>(MOST_CLIPS);
const RANGE = "-range-";
const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();

/** The recording that a clip was cut from, by the name of its folder in `vods`. */
export const recordingIdOf = ({ candidateId }: Pick<Clip, "candidateId">): string | null =>
    candidateId?.replace(/-range-\d+-\d+$|-\d+$/u, "") ?? null;

/** The title that the clip came with, unless it is the one of its whole stream. */
function ownTitle({ title, candidateId }: Clip): string | null {
    const recording = recordingIdOf({ candidateId });
    const stream = recording ? (readCandidates(recording)?.vod.title ?? readRecording(recording)?.title) : undefined;

    if (stream === undefined) {
        return candidateId?.includes(RANGE) ? null : streamTitle(title);
    }

    return streamTitle(stream) === streamTitle(title) ? null : streamTitle(title);
}

/** The words that stand on the picture when the clip starts. */
function hookOf(movie: string): string | null {
    const path = projectPathFor(movie);
    const hook = existsSync(path) ? hookIn(readProject(path), readProposals(movie)?.proposals ?? []) : null;
    return hook ? oneLine(hook.text) : null;
}

const LINE = { leastWords: 3, mostWords: 8, mostLetters: 46, beforePeakSec: 6, afterPeakSec: 1 };

/**
 * What he says when it happens: the words for which a reader took the moment, else the last whole phrase before the
 * strongest reaction. Without either nothing is best.
 */
export function bestLine(movie: string): string | null {
    const told = readTold(movie)?.quote;

    if (told && told.length <= LINE.mostLetters) {
        return oneLine(told);
    }

    // Words that only a model heard can be words that nobody said.
    const facts = isHeard(movie) ? undefined : readFacts(movie);
    const lines = facts ? saidLines(movie, { facts }) : null;

    if (!facts || !lines) {
        return null;
    }

    const [peak] = findMoments(facts).sort((a, b) => b.score - a.score);
    const phrases = phrasesOf(lines.flatMap(({ words }) => words)).flatMap((words) => {
        const text = oneLine(words.map((word) => word.text).join(" ")).replace(/[.,;:]+$/u, "");
        const isReadable =
            words.length >= LINE.leastWords && words.length <= LINE.mostWords && text.length <= LINE.mostLetters;
        const isClean = !/[[\]]/u.test(text) && !words.some((word) => swearLevel(word.text) === "strong");
        return isReadable && isClean ? [{ text, toSec: words[words.length - 1].toSec }] : [];
    });
    const [line] = phrases
        .filter(
            ({ toSec }) => peak && peak.atSec - toSec <= LINE.beforePeakSec && toSec - peak.atSec <= LINE.afterPeakSec
        )
        .sort((a, b) => Math.abs(a.toSec - peak.atSec) - Math.abs(b.toSec - peak.atSec));
    return line?.text ?? null;
}

/** The name of a streamer as he writes it, without waiting for it. */
export function streamerName(slug: string): string {
    const dir = profilesDirNow();

    try {
        return (dir ? readProfile(dir, slug)?.name : undefined) ?? slug;
    } catch (error) {
        logger.debug({ error, slug }, "[clips] a profile does not read, so its slug is the name");
        return slug;
    }
}

function find(clip: Clip, typed = readPostChoice(clip.movie).title): ClipName {
    const { movie, source, streamer } = clip;

    if (typed) {
        return { text: typed, from: "post" };
    }

    // A title made of words that a model only heard can be about something that nobody said.
    const written = isHeard(movie) ? undefined : readTitles(movie)?.title?.text;

    if (written) {
        return { text: written, from: "title" };
    }

    const own = ownTitle(clip);

    if (own) {
        return { text: own, from: "own" };
    }

    const hook = hookOf(movie);

    if (hook) {
        return { text: hook, from: "hook" };
    }

    const line = bestLine(movie);

    if (line) {
        return { text: line, from: "line" };
    }

    const at = formatTimecode(source.fromSec, { hours: "auto" });
    return { text: streamer ? `${streamerName(streamer)}, ${at}` : `${streamTitle(clip.title)}, ${at}`, from: "time" };
}

/** One broken file beside a movie leaves the clip with the title that it was saved with. */
function findOr(clip: Clip): ClipName {
    try {
        return find(clip);
    } catch (error) {
        logger.warn({ error, id: clip.id }, "[clips] nothing names this clip");
        return { text: streamTitle(clip.title), from: "own" };
    }
}

export function clipName(clip: Clip): ClipName {
    const { id, movie } = clip;
    const recording = recordingIdOf(clip);
    const files = [
        postChoicePathFor,
        titlesPathFor,
        projectPathFor,
        proposalsPathFor,
        transcriptPathFor,
        factsPathFor,
        toldPathFor,
    ];
    const saved = names(join(clipDir(id), "clip.json"), () => findOr(clip), [
        ...files.map((pathFor) => pathFor(movie)),
        ...(recording ? [candidatesPath(recording)] : []),
    ]);
    return saved ?? findOr(clip);
}

/** The name that the clip will have once this title is saved for its post. Empty gives the model's title back. */
export const nameIfTitled = (clip: Clip, title: string): string => find(clip, title.trim() || null).text;

/** The name as a person reads it. What he says stands between quotes, so that nobody takes it for a title. */
export function nameOf(clip: Clip): string {
    const { text, from } = clipName(clip);
    return from === "line" ? `“${text}”` : text;
}

/** The name of a clip that may be gone. */
export function nameOfId(clipId: string): string | null {
    const clip = knownClip(clipId);
    return clip && nameOf(clip);
}
