import { existsSync } from "node:fs";
import { join } from "node:path";
import { readManifest } from "@app/video/clips/manifest";
import { startedHere } from "@genesiscz/utils/ai/consent/started-here";
import { logger } from "@genesiscz/utils/logger";
import { buildActivity } from "../activity";
import type { CandidatesFile } from "../candidates";
import { type ChatRange, startChatLoad } from "../chat-load";
import { readClip } from "../clip";
import { clipIdFrom, savedClip } from "../cut";
import { findCandidates } from "../find";
import { soundLevels } from "../loudness";
import { planReading, readMoments, wordsOfRecording } from "../reader/read-moments";
import { savedReading } from "../reader/reader";
import { readsByItself } from "../settings";
import { type FirstRequest, sendsOf } from "../titles";
import { openTitleDoor } from "../titles-door";
import { groupViewerClips, viewerReasons, viewerScore, viewerTitles, viewerWhy } from "../viewer-moments";
import type { RatedMoment } from "./choose";
import { loudestNear } from "./range";
import { type PreparedSource, readDraft } from "./state";

const CANDIDATES = 40;
/** What a file should hold beside what viewers cut out, to choose among several files of one moment. */
const BEFORE_SEC = 6;
const AFTER_SEC = 5;

export interface MomentsInput {
    source: PreparedSource;
    fromSec: number | null;
    toSec: number | null;
    /** Load a missing chat in the background, for a better order later. */
    loadsChat: boolean;
    /** How. The service makes it a job of its queue; a command starts a program that outlives it. */
    startChat?: (vodId: string, range: ChatRange) => void;
    signal?: AbortSignal;
}

/** A clip that a person cut by hand is theirs: `prepare` neither changes nor repeats it. */
const isOwn = (momentId: string) => {
    const id = clipIdFrom(momentId);
    return savedClip(id) !== null && !readDraft(id);
};

/** Lets the reader choose too, when the person switched that on. Without it, or without its answer, the signals choose. */
async function readWords({ vod, words }: CandidatesFile, signal?: AbortSignal): Promise<boolean> {
    if (!words?.from || savedReading(vod.id)?.moments || !(await readsByItself())) {
        return false;
    }

    try {
        const track = await wordsOfRecording(vod.id, { signal });

        if (track.from === null) {
            return false;
        }

        const door = (first: FirstRequest) => {
            const { inputTokens, outputTokens } = planReading(vod.id, track);
            return openTitleDoor({
                use: "read",
                purpose: `It reads the words of "${vod.title}" and chooses the moments.`,
                sends: sendsOf(first),
                counted: inputTokens + outputTokens,
                startedBy: startedHere(),
                // A preparation, also in the night, waits for nobody.
                wait: false,
                signal,
            });
        };
        await readMoments({ vodId: vod.id, track, door, signal });
        return true;
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, id: vod.id }, "[clips] nobody read the words of a prepared recording");
        return false;
    }
}

async function momentsOfRecording(input: MomentsInput): Promise<RatedMoment[]> {
    const { source, fromSec, toSec, loadsChat, startChat, signal } = input;
    const range = { fromSec: fromSec ?? undefined, toSec: toSec ?? undefined };
    const seen = await findCandidates({ url: source.from, ...range, limit: CANDIDATES, sound: true, signal });
    const isRead = await readWords(seen, signal);
    const file = isRead
        ? await findCandidates({ url: source.from, ...range, limit: CANDIDATES, sound: true, signal })
        : seen;

    if (file.vod.chat && loadsChat) {
        // It may name other moments later; the clips that are chosen now stay.
        if (startChat) {
            startChat(file.vod.id, { url: source.from, ...range });
        } else {
            startChatLoad(file.vod.chat, { url: source.from, ...range });
        }
    }

    if (fromSec === null && toSec === null) {
        try {
            await buildActivity({ url: source.from, signal });
        } catch (error) {
            signal?.throwIfAborted();
            logger.warn({ error, id: source.id }, "[clips] the activity of a prepared recording was not built");
        }
    }

    const inside = (atSec: number) => atSec >= (fromSec ?? 0) && atSec <= (toSec ?? Number.POSITIVE_INFINITY);
    return file.candidates
        .filter((candidate) => candidate.state !== "dropped")
        .map((candidate) => ({
            momentId: candidate.id,
            stream: source.id,
            // A window of the chat search opens 20 s before the first reaction.
            peakSec: candidate.peakSec ?? Math.min(candidate.toSec, candidate.fromSec + 30),
            clipped: candidate.clipped ?? null,
            ...(candidate.around ? { around: candidate.around } : {}),
            ...(candidate.told ? { story: { fromSec: candidate.fromSec, toSec: candidate.toSec } } : {}),
            title: candidate.title ?? null,
            score: candidate.score,
            kind: candidate.kind ?? "unknown",
            reasons: candidate.reasons,
            why: candidate.why,
            file: null,
        }))
        .filter((moment) => inside(moment.peakSec));
}

/** The moments of a folder of downloaded clips: several clips of one moment are one, and count together. */
export function momentsOfFolder({ from }: Pick<PreparedSource, "from">): RatedMoment[] {
    return Object.entries(readManifest(from).providers).flatMap(([site, { clips }]) => {
        const files = Object.values(clips).flatMap((clip) => {
            const path = clip.file ? join(from, clip.file) : null;
            return path && existsSync(path)
                ? [
                      {
                          id: `${site}-${clip.id}`,
                          path,
                          url: clip.pageUrl,
                          title: clip.title,
                          views: clip.views,
                          maker: clip.creator,
                          durationSec: clip.durationSec,
                          // Without a place in its stream a clip can overlap no other one.
                          stream: clip.source?.vodOffsetSec == null ? clip.id : clip.source.streamId,
                          atSec: clip.source?.vodOffsetSec ?? 0,
                      },
                  ]
                : [];
        });
        return [...Map.groupBy(files, (file) => file.stream).entries()].flatMap(([stream, own]) =>
            groupViewerClips(own).map((group): RatedMoment => {
                const shown = (clip: (typeof own)[number]) =>
                    Math.min(clip.atSec + clip.durationSec, group.toSec + AFTER_SEC) -
                    Math.max(clip.atSec, group.fromSec - BEFORE_SEC);
                const [best] = [...group.clips].sort((a, b) => shown(b) - shown(a) || b.views - a.views);
                return {
                    momentId: best.id,
                    stream,
                    peakSec: group.peakSec,
                    clipped: { fromSec: group.fromSec, toSec: group.toSec },
                    title: viewerTitles(group.clips)[0] ?? best.title,
                    score: viewerScore(group.clips),
                    kind: "clipped",
                    reasons: viewerReasons(group.clips),
                    why: [viewerWhy(group)],
                    file: { path: best.path, url: best.url, atSec: best.atSec, by: best.maker },
                };
            })
        );
    });
}

/** A clip that a person added is its own one moment, about its loudest second. */
async function momentOfClip({ id }: Pick<PreparedSource, "id">, signal?: AbortSignal): Promise<RatedMoment> {
    const clip = readClip(id.replace(/^clip-/u, ""));
    const { fromSec } = clip.source;
    const stepSec = 0.1;
    const db = await soundLevels({ path: clip.movie, windowSec: stepSec, signal }).catch((error) => {
        signal?.throwIfAborted();
        logger.debug({ error, clip: clip.id }, "[clips] a clip without a sound");
        return [];
    });
    const { durationSec } = clip;
    const reach = { before: durationSec, after: durationSec };
    return {
        ...{ momentId: clip.id, stream: clip.id, clipped: null, title: null, score: 1, kind: "added" },
        peakSec: loudestNear(fromSec + durationSec / 2, { fromSec, stepSec, db }, reach),
        ...{ reasons: ["You added it."], why: [], file: null },
    };
}

export async function gatherMoments(input: MomentsInput): Promise<RatedMoment[]> {
    if (input.source.kind === "clip") {
        return [await momentOfClip(input.source, input.signal)];
    }

    const moments = input.source.kind === "folder" ? momentsOfFolder(input.source) : await momentsOfRecording(input);
    return moments.filter((moment) => !isOwn(moment.momentId));
}
