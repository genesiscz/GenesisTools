import { type Candidate, readCandidates } from "../candidates";
import { type Clip, clipRows } from "../clip";
import type { ClipCard } from "../clip-card";
import { clipCards } from "../clip-cards";
import { clipIdFrom, savedClip } from "../cut";
import { chatPeaks, hillsOf } from "../hills";
import { listPrepareFiles, type PrepareFile } from "../prepare/state";
import type { PostingDeps } from "../publishers/deps";
import { type PlanRow, planAsks } from "../publishers/post-place";
import type { PostRecord } from "../publishers/post-record";
import { type Recording, recordingRows } from "../recording";
import { knownVod } from "../recording-words";
import { streamTitle } from "../stream-title";
import { sameNameAsks, watchAsks } from "../streamer-names";
import { isLiveNow, noteOf, streamerRows } from "../streamer-pages";
import { readPlan } from "./areas/post-plan/handlers";
import type { Today } from "./areas/today/protocol";
import type { JobQueue } from "./jobs";
import { workAsks, workOn } from "./work-asks";

const HOUR_MS = 3600_000;
/** Last night and the evening before it: he can open the app at noon and still see what is new. */
const NEW_FOR_MS = 36 * HOUR_MS;
const MOST_STREAMS = 8;
const MOST_MOMENTS = 12;
const MOST_PEAKS = 6;
const HILL = 240;

type Stream = Today["streams"][number];

const endOf = ({ startedAt, durationSec }: Recording) => Date.parse(startedAt ?? "") + (durationSec ?? 0) * 1000;
const dayOf = (at: number | string) => new Date(at).toLocaleDateString("en-CA");

/** The moments that nobody made a clip of. A clip counts with all that was loaded for it, also when its end was cut away. */
function openMoments(recordingId: string, cards: readonly ClipCard[], clips: readonly Clip[]): Stream["moments"] {
    const ids = new Set(cards.flatMap((card) => (card.recordingId === recordingId ? [card.clipId] : [])));
    const own = clips.filter(({ id, source }) => ids.has(id) && source.site !== "file").map(({ source }) => source);
    const hasClip = ({ id, fromSec, toSec }: Candidate) =>
        savedClip(clipIdFrom(id)) !== null || own.some((source) => source.fromSec < toSec && source.toSec > fromSec);
    return (readCandidates(recordingId)?.candidates ?? [])
        .filter((item) => item.state !== "dropped" && !hasClip(item))
        .slice(0, MOST_MOMENTS)
        .map(({ id, peakSec, fromSec, why, reasons }) => ({
            id,
            atSec: peakSec ?? fromSec,
            say: why[0]?.say ?? reasons[0] ?? "A moment",
        }));
}

/** How the views of a post moved since then, against what the posts of the same streamer had at the same age. */
function viewsOf(records: readonly PostRecord[], cards: readonly ClipCard[], since: number): Today["views"] {
    const streamerOf = new Map(cards.map(({ clipId, streamer }) => [clipId, streamer]));
    // A planned post began to be planned days before it went out.
    const bornAt = (post: PostRecord) => Date.parse(post.out?.at ?? post.startedAt);
    const ageOf = (post: PostRecord, at: string) => Date.parse(at) - bornAt(post);
    const out = records.filter(({ state, views }) => state === "published" && views.length > 0);
    return out.flatMap((post) => {
        const last = post.views[post.views.length - 1];
        const before = post.views.findLast(({ at }) => Date.parse(at) < since);
        // Without a reading from before, only a post that went out since then has all its views from this time. Of an
        // older one the first reading is the first thing that is known.
        const known = before?.count ?? (bornAt(post) >= since ? 0 : post.views[0].count);
        const more = last.count - known;

        if (Date.parse(last.at) < since || more <= 0) {
            return [];
        }

        const age = ageOf(post, last.at);
        const others = out
            .filter((other) => other !== post && other.platform === post.platform)
            .filter(({ clipId }) => streamerOf.get(clipId) === streamerOf.get(post.clipId))
            .flatMap((other) => other.views.findLast(({ at }) => ageOf(other, at) <= age)?.count ?? [])
            .sort((a, b) => a - b);
        const usual = others.length >= 3 ? others[Math.floor(others.length / 2)] : null;
        return [{ clipId: post.clipId, platform: post.platform, now: last.count, more, usual }];
    });
}

export interface TodayParts {
    jobs: JobQueue;
    posting: PostingDeps;
}

/** What is new since last night: streams with their clips, posts of today, questions, views and who is live. */
export async function readToday({ jobs, posting }: TodayParts, now = Date.now()): Promise<Today> {
    const clips = clipRows();
    const headers = recordingRows();
    const readable = clips.flatMap((row) => (row.ok ? [row.value] : []));
    const cards = clipCards(readable, jobs);
    const recordings = headers.flatMap((row) => (row.ok ? [row.value] : []));
    const plan = await readPlan(jobs, posting);
    const titles = new Map(cards.map(({ clipId, title }) => [clipId, title]));
    const since = now - NEW_FOR_MS;
    const people = await streamerRows(cards, now);
    const nameOf = (slug: string | null) => people.find((row) => row.slug === slug)?.name ?? slug ?? "";
    const sameNames = await sameNameAsks(people);
    // Only the first one of a pair is offered until he says whether they are one.
    const doubted = new Set(sameNames.flatMap(({ answers }) => String(answers[0]?.params.streamer)));
    const watched = new Set(people.filter((row) => row.watched).map(({ slug }) => slug));
    const prepared = new Map(listPrepareFiles().map((file) => [file.source.id, file]));
    const isUndecided = ({ stage }: ClipCard) => stage === "new";

    const ofRecording = (id: string): Stream | null => {
        const vod = knownVod(id);
        const header = recordings.find((row) => row.id === id);
        const title = header?.title ?? readCandidates(id)?.vod.title;

        if (!vod || title === undefined) {
            return null;
        }

        return {
            ...{ recordingId: id, title: streamTitle(title), streamer: vod.streamer, name: nameOf(vod.streamer) },
            ...{ startedAt: header?.startedAt ?? null, durationSec: vod.durationSec, ...hillsOf(vod, HILL) },
            peaks: chatPeaks(vod, MOST_PEAKS),
            moments: openMoments(id, cards, readable),
            note: workOn(jobs, id) ?? prepared.get(id)?.note ?? noteOf(header, now),
            clips: cards.filter((card) => card.recordingId === id),
        };
    };
    const ofFolder = ({ source, clips: made, note }: PrepareFile): Stream => {
        const ids = new Set(made.map(({ clipId }) => clipId));
        return {
            ...{ recordingId: source.id, title: streamTitle(source.title), streamer: source.streamer },
            ...{ name: nameOf(source.streamer), startedAt: null, durationSec: 0, chat: null, sound: null },
            ...{ peaks: [], moments: [], note, clips: cards.filter(({ clipId }) => ids.has(clipId)) },
        };
    };
    const isNew = (row: Recording) =>
        !row.live && !row.goneAt && watched.has(row.streamer ?? "") && endOf(row) >= since && endOf(row) <= now;
    const openIds = new Set(cards.filter(isUndecided).flatMap(({ recordingId }) => recordingId ?? []));
    const ids = new Set([...recordings.filter(isNew).map(({ id }) => id), ...openIds]);
    const folders = [...prepared.values()].filter(({ source }) => source.kind === "folder").map(ofFolder);
    const streams = [
        ...[...ids].flatMap((id) => ofRecording(id) ?? []),
        ...folders.filter((stream) => stream.clips.some(isUndecided)),
    ];
    const isToday = (row: PlanRow) => row.group === "you" || row.group === "moving" || dayOf(row.at) === dayOf(now);
    return {
        since: new Date(since).toISOString(),
        streams: streams.sort((a, b) => newestIn(b).localeCompare(newestIn(a))).slice(0, MOST_STREAMS),
        posts: plan.rows.filter(isToday),
        asks: [
            ...planAsks(plan.rows, plan.clock, { now, titles }),
            ...workAsks(jobs),
            ...sameNames,
            ...watchAsks(people, doubted),
        ],
        views: viewsOf(plan.records, cards, since),
        live: recordings.flatMap((row) =>
            row.streamer && isLiveNow(row, now)
                ? [{ streamer: row.streamer, site: row.site, since: row.startedAt }]
                : []
        ),
        unreadable: [
            ...[...clips, ...headers].flatMap((row) => (row.ok ? [] : [{ path: row.path, why: row.why }])),
            ...plan.unreadable,
        ],
    };
}

/** When a stream began; one that nobody knows the time of stands at its newest clip. */
const newestIn = ({ startedAt, clips }: Stream) =>
    startedAt ??
    clips
        .map(({ createdAt }) => createdAt)
        .sort()
        .at(-1) ??
    "";
