import { existsSync } from "node:fs";
import { canonicalAgent } from "@genesiscz/utils/agent/recipient";
import { formatTimecode } from "@genesiscz/utils/format";
import { projectPathFor } from "@genesiscz/utils/recording-editor/project";
import { warningsOf } from "./card-warnings";
import { type Clip, movieGone } from "./clip";
import type { ClipCard } from "./clip-card";
import { decisionOf } from "./clip-decision";
import { nameOf } from "./clip-name";
import { shownCover } from "./cover";
import { type Danger, dangerOfClip } from "./danger";
import { stageOf } from "./decision";
import { savedEmote } from "./emote-art";
import { type FactsFile, factsOf, readFacts } from "./facts";
import { fileMemory } from "./file-memory";
import { loudHill } from "./loudness";
import { movieLost, movieMissing } from "./movie-back";
import { holesPathFor } from "./movie-holes";
import { clipsDir, factsPathFor, transcriptPathFor } from "./paths";
import { plainError } from "./plain-error";
import { LABELS } from "./prepare/follow";
import { sourceOfClip } from "./prepare/source";
import {
    CLIP_STEPS,
    type ClipStep,
    isOpenStep,
    isReadyClip,
    type MadeClip,
    madeClips,
    type PreparedClip,
    type PrepareFile,
    readDraft,
    STEPS_THAT_COUNT,
} from "./prepare/state";
import type { PreviewSpan } from "./preview";
import { listPosts, type PostRecord } from "./publishers/post-record";
import { readTold } from "./reader/told";
import { mainReason, type Reason, type Why, whyFromWords } from "./reasons";
import type { Wait } from "./service/areas/job/protocol";
import { isOpen, type SavedJob } from "./service/job-store";
import { playedLevels, playedMarks, playedSec, type StageMovie, secondIn, stageMovie } from "./stage-movie";
import { readStreamerMemory } from "./streamer-memory";
import { WordBook } from "./strong-words";
import { levelsPathFor, savedLevels } from "./trim-levels";

/** What the queue knows about clips that are being made. */
export interface QueueView {
    saved(): readonly SavedJob[];
    waitOf(id: string): Wait | null;
}

/** Some hundred clips are asked for again and again, and these files are the large ones. */
const MOST_CLIPS = 700;
const heardIn = fileMemory<Pick<ClipCard, "marks" | "emote">>(MOST_CLIPS);
const hillOfClip = fileMemory<Map<string, number[] | null>>(MOST_CLIPS);

const MARK_SURE = 0.5;
const MARK_GAP_SEC = 1;
const short = (sec: number) => formatTimecode(sec, { hours: "auto" });
const MARKS = { laugh: "He laughs", shout: "He shouts" } as const;
type Mark = NonNullable<ClipCard["marks"]>[number];

const sayMark = ({ reason, fromSec, toSec }: Pick<Mark, "reason" | "fromSec" | "toSec">) =>
    `${reason === "shout" ? MARKS.shout : MARKS.laugh}, ${short(fromSec)} to ${short(toSec)}`;

/** What is heard most in it. A clip that somebody cut by its seconds has no reason of its own, and this one was measured. */
function heardMost(marks: readonly Mark[]): Reason | null {
    const seconds = new Map<Reason, number>();

    for (const { reason, fromSec, toSec } of marks) {
        seconds.set(reason, (seconds.get(reason) ?? 0) + toSec - fromSec);
    }

    return [...seconds].sort(([, a], [, b]) => b - a)[0]?.[0] ?? null;
}

/** The laughs and the shouts of a clip. Two with a breath between them are one. */
function marksOf(facts: FactsFile): NonNullable<ClipCard["marks"]> {
    return (["laugh", "shout"] as const).flatMap((reason) => {
        const spans: Array<{ fromSec: number; toSec: number }> = [];

        for (const { label, score, fromSec, toSec } of factsOf(facts, "sound").sort((a, b) => a.fromSec - b.fromSec)) {
            const last = spans.at(-1);

            if (label !== reason || score < MARK_SURE) {
                continue;
            }

            if (last && fromSec - last.toSec <= MARK_GAP_SEC) {
                last.toSec = Math.max(last.toSec, toSec);
            } else {
                spans.push({ fromSec, toSec });
            }
        }

        return spans.map((span) => ({
            reason: reason satisfies Reason,
            ...span,
            say: sayMark({ reason, ...span }),
        }));
    });
}

/** What the chat of the clip reacted with, the word that most messages are. */
function emoteOf(facts: FactsFile, site: string): ClipCard["emote"] {
    const lines = factsOf(facts, "chat-line").filter(({ earlierSec }) => earlierSec === undefined);
    const spikes = factsOf(facts, "chat-spike").flatMap(({ messages = [] }) => messages);
    const best = new WordBook(lines.length > 0 ? lines : spikes).loudestIn(0, Number.POSITIVE_INFINITY);
    const id = lines.flatMap(({ emotes }) => emotes).find(({ name }) => name === best?.word)?.id;
    return best ? { name: best.word, picture: id ? savedEmote(site, id) : null, count: best.count } : undefined;
}

const BARS = 96;

/** The hill of the sound, from the levels that are saved beside the movie. A finished clip has the sound that is left in it. */
function soundOf(movie: string, stage: StageMovie | null): number[] | null {
    // Levels that ran on over a hole count no more as soon as the hole is known.
    const known = hillOfClip(levelsPathFor(movie), () => new Map(), [holesPathFor(movie), movie]);

    if (!known) {
        return null;
    }

    // An older movie without saved cuts gets no hill: neither the clip's own seconds nor today's edit are its seconds.
    if (stage && !stage.spans) {
        return null;
    }

    const cut = stage?.spans?.map(({ fromSec, toSec, speed }) => `${fromSec}-${toSec}x${speed}`).join(" ") ?? "";
    const saved = known.get(cut);

    if (saved !== undefined) {
        return saved;
    }

    const levels = savedLevels(movie);
    const db = levels && stage?.spans ? playedLevels(stage.spans, levels.db, levels.stepSec) : (levels?.db ?? []);
    const hill = db.length > 0 ? loudHill(db, BARS) : null;
    // One cut for each clip: the one of before is not asked for again.
    known.clear();
    known.set(cut, hill);
    return hill;
}

/** "It was stopped before …" for each step that did not run. */
const BEFORE: Record<ClipStep, string> = {
    cut: "it was loaded",
    scan: "anybody looked at it",
    propose: "it got its effects",
    titles: "it got its title",
    preview: "its preview was drawn",
    cutout: "his head was cut out",
};

/** What is made of the clip in each step, for "Being made, 2 of 5: his face". */
const MAKES: Record<ClipStep, string> = {
    cut: "its movie",
    scan: "his face",
    propose: "the effects",
    titles: "the title",
    preview: "the preview",
    cutout: "his head",
};

function askedOf({ params }: SavedJob): unknown {
    const asked = "request" in params ? params.request : null;
    return typeof asked === "object" && asked !== null && "source" in asked ? asked.source : params.words;
}

/**
 * The open jobs that get clips ready, by what each was asked for and by its stream, so that a batch of clips reads the
 * queue once. A clip gets its own run first, else the earliest run of its stream.
 */
export function openRuns(saved: readonly SavedJob[]) {
    const open = saved.filter((item) => isOpen(item) && item.job.kind === "prepare");
    const asked = new Map<unknown, number>();
    const streams = new Map<unknown, number>();

    for (const [at, item] of open.entries()) {
        const from = askedOf(item);
        const vod = item.job.target.vodId;

        if (!asked.has(from)) {
            asked.set(from, at);
        }

        if (vod !== undefined && !streams.has(vod)) {
            streams.set(vod, at);
        }
    }

    return (clipId: string, { source }: PrepareFile): { run: SavedJob; isOwn: boolean } | undefined => {
        const own = asked.get(sourceOfClip(clipId));

        if (own !== undefined) {
            return { run: open[own], isOwn: true };
        }

        const first = Math.min(
            streams.get(source.id) ?? Infinity,
            asked.get(source.from) ?? Infinity,
            asked.get(source.id) ?? Infinity
        );
        return first === Infinity ? undefined : { run: open[first], isOwn: false };
    };
}

function makingOf({ job }: SavedJob, { steps }: PreparedClip): NonNullable<ClipCard["making"]> {
    // The target of a turn names its step. Before the first turn it is the first step that is still open.
    const now = STEPS_THAT_COUNT.findIndex((step) => job.target.url?.startsWith(`${step}:`));
    const next = STEPS_THAT_COUNT.findIndex((step) => isOpenStep(steps[step]));
    const at = Math.max(0, now < 0 ? next : now);
    return { at: at + 1, of: STEPS_THAT_COUNT.length, what: MAKES[STEPS_THAT_COUNT[at]] };
}

/**
 * What a clip still lacks, in words. A run that was stopped is not one that works, so the page never shows it as "being
 * made" when nothing makes it.
 */
function stepOf(
    clipId: string,
    { file, moment }: MadeClip,
    queue: QueueView,
    runs: () => ReturnType<typeof openRuns>
): Pick<ClipCard, "step" | "details" | "making"> {
    const says = (step: string | null, details: string | null = null) => ({ step, details, making: null });

    if (isReadyClip(moment)) {
        return says(null);
    }

    // "Make it ready" on one clip is a run of its own, beside the one of its stream.
    const found = runs()(clipId, file);

    if (found) {
        const { run, isOwn } = found;
        const wait = queue.waitOf(run.job.id);
        const isNow = run.job.state === "running" && !wait && (isOwn || run.job.target.clipId === clipId);

        if (!isNow) {
            return says(wait?.say ?? "It waits for its turn.");
        }

        const making = makingOf(run, moment);
        return { ...says(`Being made, ${making.at} of ${making.of}: ${making.what}.`), making };
    }

    const step =
        CLIP_STEPS.find((item) => isOpenStep(moment.steps[item]) && item !== "titles" && item !== "cutout") ?? "cut";
    const { state, message } = moment.steps[step];

    if (state !== "failed") {
        return says(`It was stopped before ${BEFORE[step]}.`);
    }

    const alone = `${LABELS[step]} failed.`;
    const { say, details } = plainError(message ?? "", alone);
    return says(say === alone ? alone : `${LABELS[step]} failed: ${say}`, message ? details : null);
}

function whyOf(clip: Clip, prepared: MadeClip | undefined): Why[] {
    const own = clip.why.length > 0 ? clip.why : (prepared?.moment.why ?? []);
    return own.length > 0 ? own : whyFromWords(prepared?.moment.reasons ?? [], clip.source);
}

function originOf({ origin, candidateId, clippedBy }: Clip, main: Reason | null): ClipCard["origin"] {
    if (origin?.kind === "studio" || origin?.kind === "compilation") {
        return origin.kind;
    }

    if (clippedBy) {
        return "viewers";
    }

    const isByHand = origin ? origin.kind !== "moment" : candidateId === null && main === null;
    return isByHand || candidateId?.includes("-range-") ? "person" : main === "viewers" ? "viewers" : "app";
}

function recordingOf({ candidateId }: Clip, prepared: MadeClip | undefined): string | null {
    if (prepared?.file.source.kind === "recording") {
        return prepared.file.source.id;
    }

    const id = candidateId?.replace(/-range-\d+-\d+$|-\d+$/u, "");
    return id && existsSync(clipsDir("vods", id)) ? id : null;
}

/** The posts of a clip that are public, with their newest count of views. */
const outOf = (posts: readonly PostRecord[]): ClipCard["out"] => {
    const out = posts.filter((post) => post.state === "published");
    return out.length > 0
        ? out.map(({ platform, url, views }) => ({ platform, url, views: views.at(-1)?.count ?? null }))
        : undefined;
};

/** The marks keep their second of the clip's own movie, for the edit; a card also needs where its preview plays them. */
function dangerAsPlayed(
    danger: Danger | null,
    { spans, unplaced }: { spans: readonly PreviewSpan[] | null; unplaced: boolean }
): Danger | null {
    if (!danger) {
        return null;
    }

    const playOf = (atSec: number) => (unplaced ? null : spans ? secondIn(spans, atSec) : atSec);
    return { ...danger, marks: danger.marks.map((mark) => ({ ...mark, playSec: playOf(mark.atSec) })) };
}

function cardOf(
    clip: Clip,
    prepared: MadeClip | undefined,
    posts: readonly PostRecord[],
    queue: QueueView,
    runs: () => ReturnType<typeof openRuns>
): ClipCard {
    const { movie } = clip;
    const gone = movieGone(clip);
    const draft = readDraft(clip.id);
    const decision = decisionOf(clip);
    const why = whyOf(clip, prepared);
    const chosenFor = mainReason(why);
    const stage = gone ? null : stageMovie(clip);
    const heard = heardIn(
        factsPathFor(movie),
        () => {
            const facts = readFacts(movie);
            const emote = facts && emoteOf(facts, clip.source.site);
            return facts ? { marks: marksOf(facts), ...(emote ? { emote } : {}) } : {};
        },
        // The words are made of these two beside the facts.
        [transcriptPathFor(movie), projectPathFor(movie)]
    );
    const there = (path: string | null | undefined) => (path && existsSync(path) ? path : null);
    // Seconds of the clip's own movie mean nothing on an older movie whose cuts nobody saved.
    const spans = stage?.spans ?? null;
    const unplaced = stage !== null && spans === null;
    const marks = unplaced
        ? undefined
        : heard?.marks && spans
          ? playedMarks(spans, heard.marks, sayMark)
          : heard?.marks;
    const out = outOf(posts);
    const told = readTold(movie);
    const lost = movieLost(clip);
    const quoteSec = !told || unplaced ? null : spans ? secondIn(spans, told.quoteSec) : told.quoteSec;
    return {
        clipId: clip.id,
        title: nameOf(clip),
        streamer: clip.streamer,
        durationSec: clip.durationSec,
        playsSec: spans && playedSec(spans),
        stage: stageOf(decision, posts),
        ready: !gone && (!prepared || isReadyClip(prepared.moment)),
        ...(gone || !prepared ? { step: null, details: null, making: null } : stepOf(clip.id, prepared, queue, runs)),
        atSec: clip.source.site === "file" ? null : clip.source.fromSec,
        recordingId: recordingOf(clip, prepared),
        origin: originOf(clip, chosenFor),
        danger: gone ? null : dangerAsPlayed(dangerOfClip(clip), { spans, unplaced }),
        clippedBy: clip.clippedBy,
        decidedBy: decision
            ? decision.by.kind === "person"
                ? "you"
                : (canonicalAgent(decision.by.name) ?? decision.by.name ?? "an agent")
            : null,
        why,
        main: chosenFor ?? heardMost(marks ?? []),
        quote: told && quoteSec !== null ? { words: told.quote, atSec: quoteSec } : null,
        warnings: warningsOf(movie, stage, lost),
        gone,
        missing: gone ? movieMissing(clip) : null,
        lost,
        poster: there(draft?.poster),
        preview: stage?.path ?? null,
        previewIsNow: stage?.isNow ?? false,
        sound: soundOf(movie, stage),
        cover: shownCover(clip, clip.streamer ? readStreamerMemory(clip.streamer) : null),
        // Only the emote: the marks of `heard` are on the clock of the clip's own movie.
        ...(heard?.emote ? { emote: heard.emote } : {}),
        ...(marks ? { marks } : {}),
        ...(out ? { out } : {}),
        createdAt: clip.createdAt,
    };
}

/** Clips as every page draws them, in the order in which they are given. */
export function clipCards(clips: readonly Clip[], queue: QueueView): ClipCard[] {
    const prepared = madeClips();
    const posts = Map.groupBy(listPosts(), (post) => post.clipId);
    let found: ReturnType<typeof openRuns> | undefined;
    const runs = () => (found ??= openRuns(queue.saved()));
    return clips.map((clip) => cardOf(clip, prepared.get(clip.id), posts.get(clip.id) ?? [], queue, runs));
}
