import { logger } from "@genesiscz/utils/logger";
import { projectPathFor } from "@genesiscz/utils/recording-editor/project";
import { type Clip, knownClip, movieGone } from "../clip";
import { nameOf } from "../clip-name";
import type { ClipState } from "../clip-state";
import { openClip } from "../clip-state";
import { readCompilation } from "../compilation/store";
import { readFacts } from "../facts";
import { fileMemory } from "../file-memory";
import { clipsDir, factsPathFor, proposalsPathFor, streamerPath } from "../paths";
import { type Audience, LEVELS } from "./levels";
import { rudeWordsOf } from "./rude-words";

/** The dial of a full video: one level for all of its clips, and what each step would do to them. */

interface Counted {
    hidden: number;
    heard: number;
    byHand: number;
    softer: number;
}

export interface VideoAudience {
    /** Null: each clip keeps its own level. */
    level: Audience | null;
    levels: Array<{ id: Audience; title: string; about: string; say: string }>;
    /** What plays now, over all of its clips. */
    say: string;
    clips: Array<{ entry: string; clipId: string; title: string; level: Audience } & Counted>;
}

const plural = (number: number, one: string) => `${number} ${one}${number === 1 ? "" : "s"}`;

/** What a level leaves of a clip: what he turned over himself goes first. Null: as the clip is. */
function countAt(state: ClipState, level: Audience | null): Counted {
    const words = rudeWordsOf(state, level ?? undefined);
    const isHidden = (word: (typeof words)[number]) =>
        level === null || word.by === "hand" ? word.hidden : word.wanted;
    const said = words.filter(({ kind }) => kind === "word");
    const hidden = said.filter(isHidden).length;
    return {
        ...{ hidden, heard: said.length - hidden },
        byHand: words.filter(({ by }) => by === "hand").length,
        softer: words.filter((word) => word.kind === "scream" && isHidden(word)).length,
    };
}

interface Look {
    level: Audience;
    now: Counted;
    at: ReadonlyMap<Audience, Counted>;
}

const MOST_CLIPS = 300;
/** A page asks after every change, and a clip answers in a tenth of a second. */
const looks = fileMemory<Promise<Look>>(MOST_CLIPS);

function lookAt(clip: Clip): Promise<Look | null> {
    const { movie, streamer } = clip;

    if (movieGone(clip) || !readFacts(movie)) {
        return Promise.resolve(null);
    }

    const made = async (): Promise<Look> => {
        const state = await openClip(movie);
        const at = new Map(LEVELS.map(({ id }) => [id, countAt(state, id)]));
        return { level: state.look.audience, now: countAt(state, null), at };
    };
    const his = streamer ? [streamerPath(streamer)] : [];
    const beside = [projectPathFor(movie), proposalsPathFor(movie), ...his, clipsDir("taste.json")];
    return looks(factsPathFor(movie), made, beside) ?? Promise.resolve(null);
}

const sum = (counts: readonly Counted[], of: keyof Counted) => counts.reduce((all, count) => all + count[of], 0);

function sayOf(counts: readonly Counted[], uncounted: number): string {
    const [hidden, heard, softer] = [sum(counts, "hidden"), sum(counts, "heard"), sum(counts, "softer")];
    const byHand = sum(counts, "byHand");
    const quiet = softer > 0 ? ` ${plural(softer, "scream")} softer.` : "";
    const why = byHand > 0 ? ` ${byHand} as you said in the ${byHand === 1 ? "clip" : "clips"}.` : "";
    // A clip that nobody could look at is not a clean one.
    const missing = uncounted > 0 ? ` ${plural(uncounted, "clip")} could not be counted.` : "";
    const none = uncounted > 0 ? "the counted clips" : "these clips";
    return hidden + heard === 0
        ? `Nobody says a rude word in ${none}.${quiet}${missing}`
        : `${plural(hidden, "word")} hidden, ${heard} heard.${quiet}${why}${missing}`;
}

export async function videoAudience(id: string): Promise<VideoAudience> {
    const { audience, entries } = readCompilation(id);
    const rows: Array<{ entry: string; clipId: string; title: string; look: Look }> = [];

    for (const { id: entry, clipId } of entries) {
        const clip = knownClip(clipId);
        const look = clip ? await lookAt(clip) : null;

        if (clip && look) {
            rows.push({ entry, clipId, title: nameOf(clip), look });
            continue;
        }

        logger.info({ video: id, clipId }, "[clips] a clip is not counted: its movie is gone or nobody looked at it");
    }

    const countsAt = (level: Audience | null) =>
        rows.map(({ look }) => (level === null ? look.now : (look.at.get(level) ?? look.now)));
    const now = countsAt(audience);
    return {
        level: audience,
        levels: LEVELS.map((level) => ({
            ...{ id: level.id, title: level.title, about: level.about },
            say: sayOf(countsAt(level.id), entries.length - rows.length),
        })),
        say: sayOf(now, entries.length - rows.length),
        clips: rows.map(({ look, ...row }, index) => ({ ...row, level: audience ?? look.level, ...now[index] })),
    };
}
