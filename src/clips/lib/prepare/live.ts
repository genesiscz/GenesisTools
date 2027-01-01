import { existsSync } from "node:fs";
import { requireRecorderPart, runFaceProcess } from "@app/recorder/lib/library";
import { startedHere } from "@genesiscz/utils/ai/consent/started-here";
import { execTool } from "@genesiscz/utils/cli/tools";
import { logger } from "@genesiscz/utils/logger";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { buildActivity } from "../activity";
import { planDue } from "../audience/plan";
import { wholeChat } from "../chat-load";
import { type Clip, readClip } from "../clip";
import { type Answered, acceptProposals, proposeAndGuard, proposeForMovie } from "../clip-proposals";
import { transcribeArgs, transcriptionFailed } from "../clip-words";
import { type Cover, makeCover } from "../cover";
import { type Box, readFacts } from "../facts";
import { cleanTranscript } from "../heard-words";
import { mattePathFor } from "../matte";
import { requireScanner } from "../native-scan";
import { transcriptPathFor } from "../paths";
import { isRendered, type PreviewSpan, planPreview, renderPreview } from "../preview";
import type { ProposalsFile } from "../proposals";
import { scanMovie } from "../scan";
import { type FirstRequest, makeTitles, sendsOf, type TitlesFile } from "../titles";
import { openTitleDoor } from "../titles-door";
import { followMove } from "../trim";
import { levelsOf } from "../trim-levels";
import { change } from "../tune";
import type { RatedMoment } from "./choose";
import { type CutMoment, cutMoment } from "./cut-moment";
import { lookAtMoment } from "./look";
import { gatherMoments, type MomentsInput } from "./moments";
import { loadSettings } from "./settings";
import { profileNamed, resolveSource } from "./source";
import type { PreparedClip, PreparedSource } from "./state";

export interface StepContext {
    signal: AbortSignal;
    /** 0..1 of this step. */
    progress(fraction: number): void;
}

/** Everything `prepare` does outside its own files; a test passes a fake chain. */
export interface PrepareDeps {
    /** Throws, naming the build command, before anything is loaded when the app cannot scan or draw. */
    requireApp(): void;
    resolve(source: string, signal: AbortSignal): Promise<PreparedSource>;
    /** The whole chat of a recording, also when another process loads it already. */
    chat(url: string, signal: AbortSignal): Promise<void>;
    moments(input: MomentsInput): Promise<RatedMoment[]>;
    /** The hills of a recording, so that its page and Today have something to draw. */
    curves(url: string, signal: AbortSignal): Promise<void>;
    /** The share of the picture that is almost black around a moment, or null when nobody could look. */
    look(moment: RatedMoment, source: PreparedSource, signal: AbortSignal): Promise<number | null>;
    cut(moment: PreparedClip, source: PreparedSource, signal: AbortSignal): Promise<CutMoment>;
    /** `webcamBox`: where the other clips of the source show the webcam. */
    scan(movie: string, webcamBox: Box | null, context: StepContext): Promise<void>;
    /** `words: false` hides words that a model heard, in this and the next two. */
    propose(movie: string, words: boolean): Promise<ProposalsFile>;
    /** Proposes, and writes the guards that need nobody's click (private data on screen) into the edit. */
    guard(movie: string, words: boolean): Promise<ProposalsFile>;
    accept(movie: string, ids: readonly string[], words: boolean): Promise<Answered>;
    /** Hides the rude words that the level of the clip does not want to be heard. */
    hide(movie: string, words: boolean): Promise<void>;
    titles(clip: Clip, signal: AbortSignal): Promise<TitlesFile>;
    /** The whole clip upright and small, and one picture of it at `atSec` of the clip. */
    preview(clip: Clip, atSec: number, signal: AbortSignal): Promise<{ movie: string; poster: string | null }>;
    /** Cuts the person out of the best frame, for the card. */
    cutout(movie: string, context: StepContext): Promise<Cover>;
    /** Runs a speech model on this Mac. Only after a person said yes. */
    transcribe(clip: Clip, signal: AbortSignal): Promise<void>;
}

/** Where a second of the clip plays in its preview, after the cuts and replays of the edit. */
export function secondIn(spans: readonly PreviewSpan[], atSec: number): number {
    // The last one: a hook at the start plays the moment once before its own place.
    const span = spans.findLast((item) => atSec >= item.fromSec && atSec <= item.toSec);
    return span ? span.atSec + (atSec - span.fromSec) / span.speed : 0;
}

async function posterOf(movie: string, atSec: number, signal: AbortSignal): Promise<string | null> {
    const poster = movie.replace(/\.mp4$/, ".jpg");

    try {
        await runVideoCommand({
            command: ["ffmpeg", "-v", "error", "-y", "-ss", atSec.toFixed(2), "-i", movie, "-frames:v", "1", poster],
            signal,
        });
    } catch (error) {
        signal.throwIfAborted();
        logger.warn({ error, movie }, "[clips] no picture of a preview");
    }

    return existsSync(poster) ? poster : null;
}

export const LIVE_PREPARE: PrepareDeps = {
    requireApp() {
        requireRecorderPart("prepare clips");
        requireScanner();
    },
    resolve: resolveSource,
    chat: wholeChat,
    moments: gatherMoments,
    async curves(url, signal) {
        try {
            await buildActivity({ url, signal });
        } catch (error) {
            signal.throwIfAborted();
            logger.warn({ error, url }, "[clips] no hills for a recording");
        }
    },
    look: lookAtMoment,
    async cut(moment, source, signal) {
        const profile = source.streamer ? await profileNamed(source.streamer) : null;
        return cutMoment(moment, source, { language: profile?.languages[0] ?? null, signal });
    },
    async scan(movie, webcamBox, { signal, progress }) {
        const { maxLoad } = await loadSettings();
        const cutOut =
            readFacts(movie)?.sensors.some((sensor) => sensor.id === "matte") && existsSync(mattePathFor(movie));
        await scanMovie({
            movie,
            matte: !cutOut,
            webcamBox,
            maxLoad,
            signal,
            onProgress: (percent) => progress(percent / 100),
        });
        // For the hill on the card. A clip without a sound is a clip all the same.
        await levelsOf(movie, signal).catch((error) => {
            signal.throwIfAborted();
            logger.debug({ error, movie }, "[clips] no levels of a clip");
        });
    },
    propose: (movie, words) => proposeForMovie(movie, undefined, { words }),
    guard: (movie, words) => proposeAndGuard(movie, { words }),
    accept: (movie, ids, words) => acceptProposals(movie, ids, { by: "prepare", words }),
    hide: async (movie, words) => {
        await change(movie, planDue, { words });
    },
    async titles(clip, signal) {
        const { movie, durationSec } = clip;
        const door = (first: FirstRequest) =>
            openTitleDoor({
                use: "titles",
                purpose: `Titles for the clip "${clip.title}".`,
                sends: sendsOf(first),
                counted: null,
                startedBy: startedHere(),
                wait: false,
                signal,
            });
        return (await makeTitles({ movie, clip, durationSec, door, signal })).file;
    },
    async preview(clip, atSec, signal) {
        const plan = await planPreview(clip);

        if (!isRendered(plan)) {
            await renderPreview(plan, (argv, stop) => runFaceProcess(argv, stop), signal);
        }

        return { movie: plan.movie, poster: await posterOf(plan.movie, secondIn(plan.spans, atSec), signal) };
    },
    async cutout(movie, { signal }) {
        const { maxLoad } = await loadSettings();
        return makeCover(movie, { maxLoad, signal });
    },
    async transcribe(clip, signal) {
        const args = transcribeArgs(clip.movie, clip.language, await loadSettings());
        const result = await execTool(args, { signal, timeout: 60 * 60_000 });
        signal.throwIfAborted();

        if (!result.success || !existsSync(transcriptPathFor(clip.movie))) {
            throw transcriptionFailed(result.stderr);
        }

        await followMove(clip, [transcriptPathFor(clip.movie)]);
        cleanTranscript(clip.movie, readClip(clip.id).durationSec);
    },
};
