import type { Moment } from "./find-score";
import type { Why } from "./reasons";

/** One clip that a viewer made, with its place in the recording. */
export interface ViewerClip {
    atSec: number;
    durationSec: number;
    title: string;
    views: number;
    /** Who made it, by name or by a number, when the source says it: five clips of one person are one opinion. */
    maker?: string | number | null;
}

export interface ViewerGroup<C extends ViewerClip> {
    /** The clips that show the peak. */
    clips: C[];
    /** What most of them cut out, by their number and their views: where the moment starts, and where the joke is over. */
    fromSec: number;
    toSec: number;
    /** In the part that most of the clips show. */
    peakSec: number;
}

/** Clips that share this much of the shorter one can show the same moment. */
const SAME_SHARE = 0.3;
/** A viewer presses the button after it happened, so in a single clip the moment stands in its second half. */
const PEAK_OF_ONE = 0.62;

const endOf = (clip: ViewerClip) => clip.atSec + clip.durationSec;
const weightOf = (clip: ViewerClip) => 1 + Math.log10(1 + clip.views);

/** Clips that overlap one after the other. Over a long scene such a chain can hold several moments. */
function chainsOf<C extends ViewerClip>(clips: readonly C[]): C[][] {
    const chains: Array<{ clips: C[]; toSec: number; fromSec: number }> = [];

    for (const clip of [...clips].sort((a, b) => a.atSec - b.atSec)) {
        const chain = chains.at(-1);
        const shared = chain ? Math.min(chain.toSec, endOf(clip)) - clip.atSec : 0;

        if (chain && shared >= SAME_SHARE * Math.min(clip.durationSec, chain.toSec - chain.fromSec)) {
            chain.clips.push(clip);
            chain.toSec = Math.max(chain.toSec, endOf(clip));
        } else {
            chains.push({ clips: [clip], fromSec: clip.atSec, toSec: endOf(clip) });
        }
    }

    return chains.map((chain) => chain.clips);
}

/** The value at which half of the weight is reached, so one long clip does not stretch the others. */
function middle(clips: readonly ViewerClip[], secondOf: (clip: ViewerClip) => number): number {
    const half = clips.reduce((sum, clip) => sum + weightOf(clip), 0) / 2;
    let seen = 0;

    for (const clip of [...clips].sort((a, b) => secondOf(a) - secondOf(b))) {
        seen += weightOf(clip);

        if (seen >= half) {
            return secondOf(clip);
        }
    }

    return 0;
}

/** The moments that viewers cut out, each with the clips that show it. */
export function groupViewerClips<C extends ViewerClip>(clips: readonly C[]): ViewerGroup<C>[] {
    return chainsOf(clips)
        .flatMap((chain): ViewerGroup<C>[] => {
            const peakSec = peakOf(chain);
            const own: C[] = [];
            const rest: C[] = [];

            for (const clip of chain) {
                (clip.atSec <= peakSec && endOf(clip) >= peakSec ? own : rest).push(clip);
            }

            const group = {
                clips: own,
                fromSec: middle(own, (clip) => clip.atSec),
                toSec: middle(own, endOf),
                peakSec,
            };
            return [group, ...groupViewerClips(rest)];
        })
        .sort((a, b) => a.peakSec - b.peakSec);
}

function peakOf(clips: readonly ViewerClip[]): number {
    const edges = [...new Set(clips.flatMap((clip) => [clip.atSec, endOf(clip)]))].sort((a, b) => a - b);
    const starts = [...clips].sort((a, b) => a.atSec - b.atSec);
    const ends = [...clips].sort((a, b) => endOf(a) - endOf(b));
    let best = { weight: 0, atSec: clips[0].atSec };
    let [started, ended, weight] = [0, 0, 0];

    // Between two edges stands every clip that started at the first or before it and has not ended there.
    for (let i = 0; i + 1 < edges.length; i++) {
        while (started < starts.length && starts[started].atSec <= edges[i]) {
            weight += weightOf(starts[started++]);
        }

        while (ended < ends.length && endOf(ends[ended]) <= edges[i]) {
            weight -= weightOf(ends[ended++]);
        }

        // What adding and taking away leaves behind is no second peak.
        if (weight > best.weight + 1e-9) {
            best = { weight, atSec: edges[i] + PEAK_OF_ONE * (edges[i + 1] - edges[i]) };
        }
    }

    return best.atSec;
}

/** At most so many people made these clips. A clip that names nobody counts as one of its own. */
const mostViewers = (clips: readonly ViewerClip[]): number => {
    const named = clips.flatMap(({ maker }) => maker ?? []);
    return new Set(named).size + clips.length - named.length;
};

/** The number that is true: people, when each clip says whose it is, else clips. */
export function countOf(clips: readonly ViewerClip[]): { count: number; counts: "viewers" | "clips" } {
    return clips.every(({ maker }) => maker !== undefined && maker !== null)
        ? { count: mostViewers(clips), counts: "viewers" }
        : { count: clips.length, counts: "clips" };
}

const times = (views: number) => `seen ${views} ${views === 1 ? "time" : "times"}`;

/** "3 viewers made a clip of it, seen 40 times", or "viewers made 3 clips of it, …" when nobody knows how many they were. */
export function clippedWords(clips: readonly ViewerClip[]): string {
    const { count, counts } = countOf(clips);
    const views = clips.reduce((sum, clip) => sum + clip.views, 0);
    const who =
        count === 1
            ? "1 viewer made a clip of it"
            : counts === "viewers"
              ? `${count} viewers made a clip of it`
              : `viewers made ${count} clips of it`;
    return `${who}, ${times(views)}`;
}

/** The score of clips by six people that many saw. */
export const VIEWER_FULL_SCORE = 19;

/** On the scale of the chat score of `find`: several people are worth more than many views, and both count. */
export function viewerScore(clips: readonly ViewerClip[]): number {
    const people = mostViewers(clips);
    const views = clips.reduce((sum, clip) => sum + clip.views, 0);
    return Math.round((2 * Math.min(people, 6) + Math.min(7, 2 * Math.log10(1 + views))) * 10) / 10;
}

/** What viewers call the moment, the most seen clip first; "..." and "XD" are no names. */
export function viewerTitles(clips: readonly ViewerClip[]): string[] {
    return [...clips]
        .sort((a, b) => b.views - a.views)
        .map((clip) => clip.title.trim())
        .filter((title, index, all) => /\p{L}{3}/u.test(title) && all.indexOf(title) === index);
}

/** Why a moment is worth a look when viewers cut it out, with their number for the card. */
export function viewerWhy({
    clips,
    fromSec,
    toSec,
}: Pick<ViewerGroup<ViewerClip>, "clips" | "fromSec" | "toSec">): Why {
    return {
        signal: "viewers-clipped",
        reason: "viewers",
        score: Math.min(1, Math.round((viewerScore(clips) / VIEWER_FULL_SCORE) * 100) / 100),
        weight: VIEWER_FULL_SCORE,
        ...countOf(clips),
        fromSec: Math.max(0, fromSec),
        toSec,
        say: viewerReasons(clips)[0],
    };
}

const CALLED = "they called it ";
/** A name with so many words, nearly all of them from the title of the stream, is that title, cut off or from an hour before. */
const TITLE = { words: 4, share: 0.8 };
const wordsIn = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * What the viewers called a moment, without the title of the whole stream, which names no moment. Null: no name is left.
 * "xddddddddd" is as funny with three.
 */
export function withoutStream(reason: string, stream: string): string | null {
    if (!reason.startsWith(CALLED)) {
        return reason;
    }

    const whole = new Set(wordsIn(stream));
    const isTitle = (name: string) => {
        const words = wordsIn(name);
        const inTitle = words.filter((word) => whole.has(word));
        // A word that is said three times covers one word of the title, not three.
        const isAll = whole.size > 0 && new Set(inTitle).size === whole.size;
        return isAll || (words.length >= TITLE.words && inTitle.length >= TITLE.share * words.length);
    };
    // A name can have quotes of its own.
    const names = reason
        .slice(CALLED.length + 1, -1)
        .split('" and "')
        .filter((name) => !isTitle(name))
        .map((name) => name.replace(/(\p{L})\1{3,}/giu, "$1$1$1"));
    return names.length === 0 ? null : `${CALLED}${names.map((name) => `"${name}"`).join(" and ")}`;
}

export function viewerReasons(clips: readonly ViewerClip[]): string[] {
    const titles = viewerTitles(clips).slice(0, 2);
    return [
        clippedWords(clips),
        ...(titles.length > 0 ? [`${CALLED}${titles.map((title) => `"${title}"`).join(" and ")}`] : []),
    ];
}

/** The moments that viewers clipped, as `find` proposes them. */
export function viewerMoments(clips: readonly ViewerClip[]): Moment[] {
    return groupViewerClips(clips).map((group) => ({
        fromSec: Math.max(0, Math.round(group.fromSec)),
        toSec: Math.round(group.toSec),
        peakSec: Math.round(group.peakSec),
        clipped: { fromSec: Math.max(0, group.fromSec), toSec: group.toSec },
        title: viewerTitles(group.clips)[0],
        kind: "clipped",
        score: viewerScore(group.clips),
        reasons: viewerReasons(group.clips),
        why: [viewerWhy(group)],
    }));
}

/** One list from two signals: moments that overlap are one, with both scores and both reasons. */
export function joinMoments(heard: readonly Moment[], clipped: readonly Moment[]): Moment[] {
    const left = [...clipped];
    const take = (fits: (other: Moment) => boolean): Moment | undefined => {
        const index = left.findIndex(fits);
        return index < 0 ? undefined : left.splice(index, 1)[0];
    };
    // Those whose peak a heard moment holds come first; then an overlap of the two stretches is enough.
    const byPeak = heard.map((moment) =>
        take((other) => other.peakSec >= moment.fromSec - 5 && other.peakSec <= moment.toSec + 5)
    );
    const joined = heard.map((moment, i) => {
        const other = byPeak[i] ?? take((item) => item.fromSec <= moment.toSec + 5 && item.toSec >= moment.fromSec - 5);

        if (!other) {
            return moment;
        }

        return {
            ...moment,
            fromSec: Math.min(moment.fromSec, other.peakSec),
            toSec: Math.max(moment.toSec, other.peakSec),
            peakSec: other.peakSec,
            clipped: other.clipped,
            title: other.title,
            score: Math.round((moment.score + other.score) * 10) / 10,
            reasons: [...other.reasons, ...moment.reasons],
            why: [...other.why, ...moment.why],
        };
    });
    return [...joined, ...left].sort((a, b) => b.score - a.score);
}
