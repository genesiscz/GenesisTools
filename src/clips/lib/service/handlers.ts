import { faceReadiness } from "@app/macos/lib/permissions/part-readiness";
import { requireRecorderPart, runFaceProcess } from "@app/recorder/lib/library";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { type RpcHandlers, type RpcTable, toRpcTable } from "@genesiscz/utils/api-descriptor";
import { execTool } from "@genesiscz/utils/cli/tools";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { forRecordingPage, readActivity, withDecisions } from "../activity";
import { addClip } from "../add";
import { levelNamed } from "../audience/levels";
import { shownAudience } from "../audience/shown";
import { BrowseSources } from "../browse/sources";
import { type CandidatesFile, readCandidates } from "../candidates";
import { hearQuestion, wordsState } from "../caption-hear";
import { type Publication, readChannels } from "../channels";
import { isCandidatesOutdated, isOutdated, ratedWith } from "../chat-load";
import { loadAndRate } from "../chat-rate";
import { checkMovie } from "../check-clip";
import { type Clip, listClips, movieGone, readClip } from "../clip";
import { exportsOf } from "../clip-exports";
import { onClip } from "../clip-line";
import { nameOf } from "../clip-name";
import { acceptProposals, dropProposals, proposeForMovie, reopenProposals } from "../clip-proposals";
import { clipStepNames, openClip, undoStep } from "../clip-state";
import { type RenderStill, renderStill } from "../clip-still";
import { stepFace } from "../compilation/face-steps";
import { faceSecOf } from "../cover";
import { setCandidateState } from "../cut";
import { dangerOfClip } from "../danger";
import type { Actor } from "../decision";
import { effectFit } from "../effect-fit";
import { windowAbout } from "../effect-groups";
import { changeEffects, effectRows } from "../effect-rows";
import { type FactsFile, factsOf, readFacts } from "../facts";
import { hookIn } from "../hook";
import { type LoadLonger, loadLonger } from "../longer-movie";
import { loadMovieAgain } from "../movie-back";
import { changeNotes, readNotes } from "../notes";
import { plainError } from "../plain-error";
import { readPostChoice, savePostChoice } from "../post-choice";
import { loadFullQuality } from "../prepare/full-quality";
import { LIVE_PREPARE, type PrepareDeps } from "../prepare/live";
import { setDraftState } from "../prepare/rows";
import { sourceOfClip } from "../prepare/source";
import { readDraft, readPrepareFile } from "../prepare/state";
import { missingTogether, missingWords, wordsQuestion } from "../prepare/words";
import { isRendered, planPreview } from "../preview";
import { readProposals } from "../proposals";
import { LIVE_POSTING, type PostingDeps } from "../publishers/deps";
import { markChangedPlans } from "../publishers/plan-check";
import { addViews, listPublications, recordPublished } from "../publishers/publications";
import { SITE_NAMES } from "../publishers/site-names";
import { countViews, type ReadViews } from "../publishers/view-counts";
import { findChannel, readViews } from "../publishing";
import { addRangeCandidate } from "../range-candidate";
import { type OpenSound, openSound } from "../reader/recording-transcribe";
import { readTold } from "../reader/told";
import { type KnownVod, knownVod } from "../recording-words";
import { personOf } from "../same-person";
import { scanMovie } from "../scan";
import { followFacts } from "../scenes/change";
import { shownScenes } from "../scenes/shown";
import { nothingBecause } from "../signal-moments";
import { levelsOf } from "../snap-range";
import { noteStageMovie } from "../stage-movie";
import { readRecordingStream } from "../stream";
import { streamTitle } from "../stream-title";
import { readStreamerMemory } from "../streamer-memory";
import { LIVE_WRITER, type WriterDeps } from "../studio/writer/run";
import { lookFor } from "../taste";
import type { TickDeps } from "../tick";
import { armTick, disarmTick } from "../tick-task";
import { readTitles, type TitleDoor } from "../titles";
import { openTitleDoor, type TitleAsk } from "../titles-door";
import { trimState } from "../trim";
import { LIVE_SITES } from "../watch-look";
import { answerWebcam, newWebcam, webcamSeen } from "../webcam";
import { audienceHandlers } from "./areas/audience/handlers";
import { browseHandlers } from "./areas/browse/handlers";
import { clipAreaHandlers } from "./areas/clips/handlers";
import { compilationHandlers } from "./areas/compilation/handlers";
import { exportHandlers } from "./areas/export/handlers";
import { jobHandlers } from "./areas/job/handlers";
import { momentsHandlers } from "./areas/moments/handlers";
import { postPlanHandlers, stopPost, TOO_LATE_TO_STOP } from "./areas/post-plan/handlers";
import { recordingHandlers } from "./areas/recording/handlers";
import { settingsHandlers } from "./areas/settings/handlers";
import { shapeHandlers } from "./areas/shape/handlers";
import { todayHandlers } from "./areas/today/handlers";
import { videoPostHandlers } from "./areas/video-post/handlers";
import { watchHandlers } from "./areas/watch/handlers";
import { wordsHandlers } from "./areas/words/handlers";
import { captionHandlers } from "./captions-handlers";
import { registerClipRunners } from "./clip-runners";
import { itemHandlers } from "./item-handlers";
import { streamName } from "./job-names";
import { keyOf } from "./job-rules";
import { isOpen } from "./job-store";
import type { JobQueue } from "./jobs";
import { layoutHandlers } from "./layout-handlers";
import type { MacReader } from "./mac-now";
import { LIVE_MEASURING, type MeasuringDeps, measureHandlers } from "./measure-handlers";
import { buildOverview, hasWords } from "./overview";
import { pieceHandlers } from "./piece-handlers";
import { plainWarnings } from "./plain-warnings";
import type { PrepareRuns } from "./prepare-runs";
import {
    type Changed,
    CLIPS_ERRORS,
    CLIPS_PROTOCOL,
    type ClipDetail,
    clipsApi,
    type EffectRow,
    type Job,
} from "./protocol";
import { publishHandlers } from "./publish-handlers";
import { LIVE_READING, type ReadingDeps, readHandlers } from "./read-handlers";
import { forWindow } from "./scan-first";
import { shapeDetail } from "./shape-detail";
import { shapeDoors } from "./shape-doors";
import { LIVE_STUDIO, type StudioDeps, stopStudioPart, studioHandlers } from "./studio-handlers";
import { studioWriterHandlers } from "./studio-writer-handlers";
import { clipStyleHandlers } from "./style-handlers";
import { transcribeByItselfQuietly, transcribeHandlers } from "./transcribe-handlers";
import { trimHandlers } from "./trim-handlers";
import { answered, shownLook, shownProposals, tuneHandlers } from "./tune-handlers";

const { log } = logger.scoped("clips-service");

/** What reaches outside this process; a test passes fakes, so nothing is transcribed or rendered there. */
export interface HandlerDeps {
    readStream: typeof readRecordingStream;
    /** The sound of a whole recording, part by part. */
    openSound: OpenSound;
    /** Ends with the signal, and with it its child processes. */
    transcribe: (args: string[], signal: AbortSignal) => Promise<{ success: boolean; stderr: string }>;
    /** Throws, naming the build command, when the installed app cannot render. */
    requireExporter: () => void;
    /** The same without an error, for an export that nobody asked for. */
    canExport: () => boolean;
    renderExport: (argv: string[], signal: AbortSignal) => ReturnType<typeof runFaceProcess>;
    /** One picture of an edit. */
    renderStill: RenderStill;
    /** The door to the model of the titles; asked only when no answer is saved. It asks for the account first. */
    titleDoor: (ask: TitleAsk) => Promise<TitleDoor>;
    prepare: PrepareDeps;
    addClip: typeof addClip;
    /** The sites that Browse lists. */
    browse: typeof CLIP_PROVIDERS;
    /** Looks at the whole clip; about as long as the clip itself. */
    scan: typeof scanMovie;
    loadFullQuality: typeof loadFullQuality;
    /** The movie of a clip once more, after it was moved or deleted. */
    loadMovieAgain: typeof loadMovieAgain;
    /** A longer stretch of the clip's recording. */
    loadLonger: LoadLonger;
    /** How loud a part of a recording is, from its sound alone. */
    hearPart: typeof levelsOf;
    /** The chat of a recording, and its moments with it. */
    loadChat: typeof loadAndRate;
    posting: PostingDeps;
    measuring: MeasuringDeps;
    reading: ReadingDeps;
    /** The orders of the AI layer and the loading of a source. */
    studio: StudioDeps;
    /** The model, the search and the loading of pages of the writer and the judge. */
    writer: WriterDeps;
    /** The sites that the clock looks at, and its task in tools daemon. */
    clock: Pick<TickDeps, "sites" | "arm" | "disarm">;
    /** The number that a site shows for a public link. */
    readViews: ReadViews;
}

export const LIVE_DEPS: HandlerDeps = {
    readStream: readRecordingStream,
    openSound,
    transcribe: (args, signal) => execTool(args, { signal }),
    requireExporter: () => requireRecorderPart("export a clip"),
    canExport: () => faceReadiness("--recorder", { build: "refuse", stale: "accept" }).ready,
    renderExport: (argv, signal) => runFaceProcess(argv, signal),
    renderStill,
    titleDoor: (ask) => openTitleDoor(ask),
    prepare: LIVE_PREPARE,
    addClip,
    browse: CLIP_PROVIDERS,
    scan: scanMovie,
    loadFullQuality,
    loadMovieAgain,
    loadLonger,
    hearPart: levelsOf,
    loadChat: loadAndRate,
    posting: LIVE_POSTING,
    measuring: LIVE_MEASURING,
    reading: LIVE_READING,
    studio: LIVE_STUDIO,
    writer: LIVE_WRITER,
    clock: { sites: LIVE_SITES, arm: armTick, disarm: disarmTick },
    readViews,
};

function publicationOn(clipId: string, platform: Publication["platform"]): Publication {
    const item = listPublications().find((row) => row.clipId === clipId && row.platform === platform);

    if (!item) {
        throw notFound(`This clip is not out on ${SITE_NAMES[platform]} yet.`);
    }

    return item;
}

const NO_CURVES = "The moments of this recording could not be found.";
const SOUND_ASKS = "This Mac can write them down from the sound, and that takes a while.";
const SET_PROPOSALS = { dropped: dropProposals, proposed: reopenProposals } as const;

export interface HandlerContext {
    signal: AbortSignal;
    /** Who calls, read from the process behind the socket at the first ask. */
    by: () => Actor;
}

export interface ServiceParts {
    jobs: JobQueue;
    runs: PrepareRuns;
    changed: (change: Changed) => void;
    deps: HandlerDeps;
    version: () => string;
    /** What the queue knows of this Mac. */
    mac: MacReader;
}

function notFound(message: string): RpcError {
    return new RpcError(CLIPS_ERRORS.notFound, message);
}

/** The files keep the title of the site; a window shows it without the chat commands. */
const withCleanTitle = <T extends { vod: { title: string } }>(file: T): T => ({
    ...file,
    vod: { ...file.vod, title: streamTitle(file.vod.title) },
});

function vodOf(vodId: string): KnownVod {
    const vod = knownVod(vodId);

    if (!vod) {
        throw notFound(`No recording ${vodId}: open it first`);
    }

    return vod;
}

/** The clip, also when its movie is gone: a person can still drop it or say where it was posted. */
function anyClipOf(clipId: string): Clip {
    try {
        return readClip(clipId);
    } catch (error) {
        throw notFound(error instanceof Error ? error.message : String(error));
    }
}

/** A clip whose movie is there. Everything that shows, changes or makes something needs it. */
function clipOf(clipId: string): Clip {
    const clip = anyClipOf(clipId);
    const gone = movieGone(clip);

    if (gone) {
        throw notFound(gone);
    }

    return clip;
}

function candidatesOf(vodId: string) {
    const file = readCandidates(vodId);

    if (!file) {
        throw notFound("Nobody looked at this recording yet. Open it first.");
    }

    return file;
}

function postOf(movie: string): ClipDetail["post"] {
    const { version: _, ...post } = readPostChoice(movie);
    return post;
}

function notesOf(movie: string): ClipDetail["notes"] {
    const { version: _version, ...notes } = readNotes(movie);
    return notes;
}

function webcamQuestion(clip: Clip, facts: FactsFile | undefined): ClipDetail["webcam"] {
    const found = clip.streamer && facts ? newWebcam(facts, readStreamerMemory(clip.streamer)) : null;
    return clip.streamer && found
        ? { streamer: clip.streamer, box: found.box, fromSec: found.fromSec, toSec: found.toSec }
        : null;
}

/** A movie that cannot be read has no ends to move, and everything else of the clip still shows. */
async function trimOf(clip: Clip, edit: EditProject | undefined): Promise<ClipDetail["trim"]> {
    try {
        return await trimState(clip, edit);
    } catch (error) {
        log.warn({ error, clip: clip.id }, "the ends of a clip cannot be read");
        return null;
    }
}

/** `format`: the clip as it is in that shape. */
async function clipDetail(clipId: string, format?: string): Promise<ClipDetail> {
    const clip = clipOf(clipId);
    const facts = readFacts(clip.movie);
    const shape = format ? await shapeDetail(clip, format) : null;
    const state = facts ? (shape?.state ?? (await openClip(clip.movie))) : null;
    const { undo, redo } = shape?.steps ?? (state ? clipStepNames(clip.movie, state.edit) : { undo: null, redo: null });
    const counts: Record<string, number> = {};

    for (const fact of facts?.facts ?? []) {
        counts[fact.kind] = (counts[fact.kind] ?? 0) + 1;
    }

    return {
        clip: { ...clip, title: nameOf(clip) },
        danger: dangerOfClip(clip),
        facts: {
            scanned: facts !== undefined,
            sensors: facts?.sensors ?? [],
            counts,
            webcam: facts ? (factsOf(facts, "webcam-box")[0]?.box ?? null) : null,
            faceSec: facts ? faceSecOf(clip.movie, facts) : null,
        },
        proposals: state ? shownProposals(state.file.proposals, state.input.context) : [],
        spans: state ? shownScenes(state) : [],
        look: shownLook(state?.look ?? lookFor(clip.streamer), state),
        effects: state ? null : [],
        undo,
        redo,
        revision: state?.edit.revision ?? null,
        trim: await trimOf(clip, state?.edit),
        transcript: hasWords(clip.movie),
        words: wordsState(clip),
        exports: exportsOf(clipId),
        titles: readTitles(clip.movie) ?? null,
        hook: state ? hookIn(state.edit, state.file.proposals) : null,
        post: postOf(clip.movie),
        notes: notesOf(clip.movie),
        told: readTold(clip.movie),
        // What is heard is one thing in every shape, and the clip itself has it.
        audience: state ? shownAudience(shape ? await openClip(clip.movie) : state) : null,
        webcam: webcamQuestion(clip, facts),
        shape: shape?.shape ?? null,
    };
}

function effectList(streamer: string | undefined): { effects: EffectRow[] } {
    return {
        effects: effectRows(streamer).map((row) => ({
            ...row,
            about: windowAbout(row),
            learned: row.learned ?? null,
            silent: row.silent ?? false,
        })),
    };
}

export function clipsHandlers({ jobs, runs, changed, deps, version, mac }: ServiceParts): RpcTable<HandlerContext> {
    const checkPlans = async (clipId: string, signal: AbortSignal, why?: string) => {
        if ((await markChangedPlans(deps.posting, clipId, signal, why)).length > 0) {
            changed({ what: "post", id: clipId });
        }
    };
    const doors = shapeDoors({ clipOf, detail: clipDetail, changed });
    const askedFor = new Map<string, string>();
    /**
     * The moments and the curves that a page shows are older than their chat or than what he chose. A job finds them again:
     * it stands in "At work", and "Stop all" ends it. A page that did it by itself loaded 500 MB after "Stop all"
     * (2026-12-28). Once for each state of the chat and the choices, or a site that does not answer is asked for ever.
     */
    const findAgain = ({ vod }: CandidatesFile, by: Actor): Job | null => {
        const state = SafeJSON.stringify(ratedWith(vod));

        if (askedFor.get(vod.id) === state) {
            return null;
        }

        askedFor.set(vod.id, state);
        const { id: vodId, url } = vod;
        return jobs.add({
            kind: "recording.open",
            key: keyOf({ kind: "recording.open", target: { url } }),
            label: `Finding the moments of ${streamTitle(vod.title)} again`,
            target: { vodId, url },
            params: { url },
            by,
        });
    };
    const prepareClip = ({ id, title }: Clip, by: Actor) => {
        runs.start({ source: sourceOfClip(id), count: 1 }, by, title);
    };
    registerClipRunners({
        ...{ jobs, changed, deps, clipOf, checkPlans, prepareClip },
        putIn: ({ method, params, by }, signal) => table.call(method, params, { signal, by: () => by }),
    });
    const handlers: RpcHandlers<typeof clipsApi, HandlerContext> = {
        hello: ({ protocol }) => {
            if (protocol !== CLIPS_PROTOCOL) {
                throw new RpcError(
                    CLIPS_ERRORS.refused,
                    `This service speaks protocol ${CLIPS_PROTOCOL}, not ${protocol}: rebuild the app or restart the service`
                );
            }

            return {
                protocol: CLIPS_PROTOCOL,
                methods: clipsApi.methods.map((method) => method.name),
                version: version(),
            };
        },
        overview: () => buildOverview(),
        "recording.open": ({ url }, { by }) => ({
            job: jobs.add({
                kind: "recording.open",
                label: `Finding the moments of ${streamName(url)}`,
                target: { url },
                params: { url },
                by: by(),
            }),
        }),
        "recording.activity": async ({ vodId }, { signal, by }) => {
            const activity = readActivity(vodId);
            const file = readCandidates(vodId);
            const isOld = file && (activity ? isOutdated(file.vod, activity) : isCandidatesOutdated(file));
            const job = file && isOld ? findAgain(file, by()) : null;

            // The old curves stand on the page until the new ones are there. Without any, the page waits for the job.
            if (job && !activity) {
                const { job: ended, wait } = await jobs.settled(job.id, signal);

                if (ended?.state !== "done") {
                    throw new RpcError(CLIPS_ERRORS.refused, wait?.say ?? ended?.message ?? NO_CURVES);
                }
            }

            const now = readActivity(vodId);

            if (!now) {
                throw notFound("Nobody looked for the moments of this recording yet.");
            }

            return withCleanTitle(forRecordingPage(withDecisions(now, readCandidates(vodId)?.candidates ?? [])));
        },
        "recording.candidates": async ({ vodId }, { by }) => {
            const file = candidatesOf(vodId);

            if (isCandidatesOutdated(file)) {
                findAgain(file, by());
            }

            if (by().kind === "person") {
                await transcribeByItselfQuietly(jobs, vodId);
            }

            return { ...withCleanTitle(file), nothingBecause: nothingBecause(vodId) };
        },
        "recording.stream": async ({ vodId }, { signal }) => {
            const stream = await deps.readStream(candidatesOf(vodId).vod.url, signal);

            if (!stream) {
                throw new RpcError(CLIPS_ERRORS.refused, "YouTube plays this recording on its own page only");
            }

            return stream;
        },
        "candidate.set": ({ vodId, id, state }) => {
            if (!candidatesOf(vodId).candidates.some((item) => item.id === id)) {
                throw notFound("This moment is not there any more.");
            }

            const [candidate] = setCandidateState([id], state);
            changed({ what: "recording", id: vodId });
            return { candidate };
        },
        "clip.cut": (params, { by }) => {
            candidatesOf(params.vodId);
            const candidateId =
                "candidateId" in params
                    ? params.candidateId
                    : addRangeCandidate(params.vodId, params.fromSec, params.toSec).id;

            if (!candidatesOf(params.vodId).candidates.some((item) => item.id === candidateId)) {
                throw notFound("This moment is not there any more.");
            }

            return {
                job: jobs.add({
                    kind: "clip.cut",
                    label: `Loading a moment of ${streamName(params.vodId)}`,
                    target: { vodId: params.vodId, url: candidateId },
                    params: {
                        ...{ vodId: params.vodId, candidateId, quality: params.quality, by: by() },
                        // The person drew the ends of a range, so they stay where they are.
                        exact: !("candidateId" in params),
                    },
                    by: by(),
                }),
            };
        },
        "clip.get": ({ clipId, format }) => clipDetail(clipId, format),
        "clip.scan": ({ clipId }, { by }) => {
            const clip = clipOf(clipId);
            return {
                job: jobs.add({
                    kind: "clip.scan",
                    label: `Looking at ${nameOf(clip)} and cutting him out`,
                    target: { clipId },
                    params: { clipId },
                    by: by(),
                }),
            };
        },
        "clip.point": ({ clipId, ...click }, { by }) => {
            const clip = clipOf(clipId);
            return {
                job: jobs.add({
                    kind: "clip.point",
                    label: `Following a thing in ${nameOf(clip)}`,
                    target: { clipId },
                    params: { clipId, ...click },
                    by: by(),
                }),
            };
        },
        "clip.propose": ({ clipId }, { by }) => {
            const clip = clipOf(clipId);
            return {
                job: jobs.add({
                    kind: "clip.propose",
                    label: `Choosing effects for ${nameOf(clip)}`,
                    target: { clipId },
                    params: { clipId },
                    by: by(),
                }),
            };
        },
        "proposal.set": async ({ clipId, format, ids, state, replace }) => {
            const answer = await doors.answerIdeas({ clipId, format }, ids, (movie, names) =>
                state === "accepted" ? acceptProposals(movie, names, { replace }) : SET_PROPOSALS[state](movie, names)
            );
            changed({ what: "clip", id: clipId });
            return {
                ...(await clipDetail(clipId, format)),
                ...{ changed: answer.changed, unchanged: answer.unchanged, warnings: plainWarnings(answer.warnings) },
            };
        },
        "clip.undo": async ({ clipId, format }) => {
            const clip = clipOf(clipId);
            const { movie } = clip;
            const warnings = format ? await stepFace(clip, formatNamed(format), -1) : [];

            if (!format) {
                await undoStep(movie);

                if (readFacts(movie)) {
                    await proposeForMovie(movie);
                }
            }

            return doors.answer({ clipId, format }, warnings);
        },
        "clip.transcribe": ({ clipId, confirmed }, { by }) => {
            const clip = clipOf(clipId);

            const again = hasWords(clip.movie) ? wordsState(clip)?.hearAgain : undefined;

            if (hasWords(clip.movie) && !again) {
                return { status: "present" as const };
            }

            const reason = again ? hearQuestion(clip.durationSec) : SOUND_ASKS;

            if (!confirmed) {
                return {
                    status: "confirm" as const,
                    durationSec: clip.durationSec,
                    reason,
                };
            }

            return {
                status: "started" as const,
                job: jobs.add({
                    kind: "clip.transcribe",
                    label: again ? `Hearing ${nameOf(clip)} again` : `Transcribing ${nameOf(clip)}`,
                    target: { clipId },
                    params: { clipId },
                    by: by(),
                    yes: { to: "transcribe", shown: reason, at: new Date().toISOString() },
                }),
            };
        },
        "clip.check": async ({ clipId, channelId, platform, caption }, { signal }) => {
            const clip = clipOf(clipId);
            const { findings, verdict, suggestedCaption, movie } = await checkMovie({
                movie: exportsOf(clipId)[0] ?? clip.movie,
                channel: findChannel(readChannels(), channelId),
                platform: platform ?? null,
                caption: caption ?? "",
                signal,
            });
            return { findings, verdict, suggestedCaption, movie };
        },
        "clip.titles": ({ clipId, again }, { by }) => {
            const clip = clipOf(clipId);
            return {
                job: jobs.add({
                    kind: "clip.titles",
                    label: `Titles for ${nameOf(clip)}`,
                    target: { clipId },
                    params: { clipId, again },
                    by: by(),
                }),
            };
        },
        "clip.pair": ({ clipId, others, as }, { by }) => {
            const clip = clipOf(clipId);
            others.forEach(clipOf);

            if (new Set([clipId, ...others]).size !== others.length + 1) {
                throw new RpcError(CLIPS_ERRORS.refused, "Give different clips");
            }

            return {
                job: jobs.add({
                    kind: "clip.pair",
                    label: `Lining up the clips with ${nameOf(clip)}`,
                    target: { clipId, url: others.join(",") },
                    params: { clipId, others, as },
                    by: by(),
                }),
            };
        },
        "clip.notes": ({ clipId, kind }, { by }) => {
            const clip = clipOf(clipId);
            return {
                job: jobs.add({
                    kind: "clip.notes",
                    label: `Claude reads ${nameOf(clip)}`,
                    target: { clipId, url: kind },
                    params: { clipId, kind },
                    by: by(),
                }),
            };
        },
        "clip.notes.check": async ({ clipId, ...check }) => {
            const { movie } = clipOf(clipId);
            changeNotes(movie, ({ checks }) => ({
                checks: [...checks.filter((item) => item.claim !== check.claim), check],
            }));

            if (readFacts(movie)) {
                await proposeForMovie(movie);
            }

            changed({ what: "clip", id: clipId });
            return { notes: notesOf(movie) };
        },
        "clip.post.set": async ({ clipId, ...change }, { signal }) => {
            const { movie } = clipOf(clipId);
            savePostChoice(movie, change);

            // The title is in the caption, so a post that waits may be another one now.
            if (change.title !== undefined) {
                await checkPlans(clipId, signal);
            }

            return { post: postOf(movie) };
        },
        "streamer.webcam.get": ({ streamer }) => {
            const memory = readStreamerMemory(streamer);
            const own = listClips().filter((clip) => clip.streamer && personOf(clip.streamer) === personOf(streamer));
            return { streamer, box: memory.webcamBox, seen: webcamSeen(own, memory) };
        },
        "streamer.webcam.set": async ({ streamer, box, clipId }) => {
            const clip = clipId ? clipOf(clipId) : null;

            if (clip && clip.streamer !== streamer) {
                throw new RpcError(CLIPS_ERRORS.refused, `The clip ${clip.id} is not from ${streamer}`);
            }

            const answerNow = () => answerWebcam({ streamer, box, movie: clip?.movie ?? null });
            const { memory, rescan } = clip
                ? await onClip(clip.movie, async () => {
                      const said = answerNow();

                      if (!said.rescan && readProposals(clip.movie)) {
                          await (said.corrected ? followFacts : proposeForMovie)(clip.movie);
                      }

                      return said;
                  })
                : answerNow();

            if (clip) {
                changed({ what: "clip", id: clip.id });
            }

            return { streamer, box: memory.webcamBox, rescan };
        },
        "clip.export": ({ clipId, variant, audience }, { by }) => {
            const clip = clipOf(clipId);
            deps.requireExporter();
            return {
                job: jobs.add({
                    kind: "clip.export",
                    label: `Exporting ${nameOf(clip)}${audience ? ` for “${levelNamed(audience).title}”` : ""}`,
                    target: { clipId, url: variant ?? audience },
                    params: { clipId, variant, audience },
                    by: by(),
                }),
            };
        },
        "clip.preview": async ({ clipId, proposalId }, { by }) => {
            const clip = clipOf(clipId);
            const plan = await planPreview(clip, proposalId);

            if (isRendered(plan)) {
                if (!proposalId) {
                    noteStageMovie(clip, plan);
                }

                return { status: "ready" as const, path: plan.movie, spans: plan.spans };
            }

            deps.requireExporter();
            return {
                status: "started" as const,
                job: jobs.add({
                    kind: "clip.preview",
                    label: `Preview of ${nameOf(clip)}`,
                    target: { clipId, url: proposalId },
                    first: true,
                    params: { clipId, proposalId },
                    by: by(),
                }),
            };
        },
        "prepare.start": (request, { by }) => {
            deps.prepare.requireApp();
            return { run: runs.start(request, by()) };
        },
        "prepare.status": () => ({ runs: runs.list() }),
        "prepare.stop": ({ runId }) => {
            const run = runs.stop(runId);

            if (!run) {
                throw notFound(`No preparation ${runId} runs here`);
            }

            return { run };
        },
        "prepare.words": ({ sourceId, also = [], confirmed }, { by }) => {
            const open = [sourceId, ...also].flatMap((source) => {
                const file = readPrepareFile(source);

                if (!file) {
                    throw notFound(`Nothing is prepared under ${source}`);
                }

                const words = missingWords(file);
                return words ? [{ source, words }] : [];
            });

            if (open.length === 0) {
                return { status: "present" as const };
            }

            const words = missingTogether(open.map((one) => one.words));
            const question = wordsQuestion(words);

            if (!confirmed) {
                return { status: "confirm" as const, words, question };
            }

            const [run] = open.map(({ source }) => runs.words(source, { shown: question, by: by() }));
            return { status: "started" as const, run };
        },
        "draft.set": ({ clipId, state }, { by }) => {
            const known = readDraft(clipId);

            if (!known) {
                throw notFound(`${clipId} is not a prepared clip`);
            }

            const draft = setDraftState(clipId, state, by());
            changed({ what: "clip", id: clipId });

            if (state === "picked" && known.quality === "low") {
                jobs.add({
                    kind: "clip.quality",
                    label: `Loading the best picture of ${draft.title}`,
                    target: { clipId },
                    params: { clipId },
                    by: by(),
                });
            }

            return { draft };
        },
        "publication.add": ({ clipId, channelId, platform, url, submitted }) => {
            anyClipOf(clipId);
            const channel = findChannel(readChannels(), channelId);
            const publication = recordPublished({
                clipId,
                channelId: channel.id,
                platform,
                url: url ?? null,
                submitted: Boolean(submitted),
                now: new Date().toISOString(),
            });

            changed({ what: "channels", id: channelId });
            return { publication };
        },
        "publication.count": async ({ clipId, platform }, { signal }) => {
            const item = publicationOn(clipId, platform);
            const site = SITE_NAMES[platform];

            if (!item.url) {
                throw new RpcError(CLIPS_ERRORS.refused, "This post has no link, so nothing can be read.");
            }

            let written: Publication | null;

            try {
                written = await countViews(item, { read: deps.readViews, signal });
            } catch (error) {
                log.warn({ error, clipId, platform }, "the views did not read");
                throw new RpcError(CLIPS_ERRORS.refused, `${site} did not answer. Write the number yourself.`);
            }

            changed({ what: "channels", id: item.channelId });
            return { publication: written ?? item, counted: written !== null };
        },
        "publication.views": ({ clipId, platform, count }) => {
            publicationOn(clipId, platform);
            const publication = addViews({ clipId, platform }, count, new Date().toISOString());
            changed({ what: "channels", id: publication.channelId });
            return { publication };
        },
        ...publishHandlers({ jobs, changed, posting: deps.posting }),
        ...postPlanHandlers({ jobs, changed, posting: deps.posting }),
        ...exportHandlers(),
        ...clipStyleHandlers(deps),
        ...wordsHandlers({ clipOf, detail: clipDetail, changed }),
        ...audienceHandlers({ clipOf, detail: clipDetail, changed, jobs, deps }),
        ...shapeHandlers({ clipOf, detail: clipDetail, changed }),
        ...measureHandlers({ jobs, changed, measuring: deps.measuring }),
        ...transcribeHandlers({ jobs, changed, open: deps.openSound, transcribe: deps.transcribe }),
        ...readHandlers({ jobs, changed, reading: deps.reading }),
        ...tuneHandlers({ clipOf, detail: clipDetail, changed, renderStill: deps.renderStill }),
        ...captionHandlers({ clipOf, detail: clipDetail, changed, jobs, deps }),
        ...trimHandlers({ jobs, clipOf, detail: clipDetail, changed, load: deps.loadLonger }),
        ...pieceHandlers({ clipOf, detail: clipDetail, changed }),
        ...itemHandlers({ clipOf, detail: clipDetail, changed }),
        ...layoutHandlers({ clipOf, detail: clipDetail, changed }),
        ...studioHandlers({ jobs, changed, deps: deps.studio }),
        ...studioWriterHandlers({ jobs, changed, deps: deps.writer }),
        ...compilationHandlers({ jobs, changed, renderMovie: deps.renderExport, renderStill: deps.renderStill }),
        ...videoPostHandlers(),
        "effects.list": ({ streamer }) => effectList(streamer),
        "effects.set": ({ effect, comes, on, streamer, reset }) =>
            answered(async () => {
                changeEffects(effect, { comes, on: on === true, off: on === false, streamer, reset });
                changed({ what: "effects", id: effect ?? null });
                return effectList(streamer);
            }),
        "effects.fit": ({ effect }) => answered(() => effectFit(effect)),
        ...todayHandlers({ jobs, posting: deps.posting }),
        // This service runs already, so the clock has nothing to start.
        ...watchHandlers({
            ...{ jobs, changed, checkPlans },
            clock: { ...deps.clock, mac: mac.read, start: async () => true, views: async () => undefined },
        }),
        ...momentsHandlers({ changed }),
        ...settingsHandlers({ changed }),
        ...recordingHandlers({
            ...{ vodOf, changed },
            hear: (part) =>
                jobs.register.beside({ what: "Listens to a part of a recording" }, (signal) =>
                    deps.hearPart({ ...part, signal })
                ),
        }),
        ...clipAreaHandlers({
            ...{ jobs, clipOf: anyClipOf, changed, deps, prepareClip },
        }),
        ...browseHandlers({
            ...{ jobs, changed, deps, prepareClip, sources: new BrowseSources(deps.browse) },
            clock: { ...deps.clock, mac: mac.read, start: async () => true, views: async () => undefined },
        }),
        ...jobHandlers({ jobs, changed, forgetMac: mac.forget }),
        "job.list": () => ({ jobs: jobs.list() }),
        "job.cancel": async ({ jobId }) => {
            const saved = jobs.saved().find(({ job }) => job.id === jobId);
            // The end of a yes to money is on the disk before the job is stopped: a service that dies between the two
            // must not leave an order that the next one sends.
            const unsaved =
                saved && isOpen(saved)
                    ? await stopStudioPart(saved, deps.studio).then(
                          () => null,
                          (error: unknown) => plainError(error).say
                      )
                    : null;
            // Only a person's Stop comes this way; a service that ends cancels its jobs itself. His word is on the disk
            // before the run is cut. A post that its site may have is not cut: only the answer would be lost.
            if (saved && isOpen(saved) && !stopPost(saved.job)) {
                throw new RpcError(CLIPS_ERRORS.refused, TOO_LATE_TO_STOP);
            }

            const job = jobs.cancel(jobId);

            if (!job) {
                throw notFound("This work is not there any more.");
            }

            if (unsaved) {
                throw new RpcError(CLIPS_ERRORS.refused, `It is stopped, but the new order was not saved: ${unsaved}`);
            }

            return { job };
        },
    };

    const table = toRpcTable(clipsApi, handlers);
    return forWindow(table, { jobs, clipOf, detail: clipDetail });
}
