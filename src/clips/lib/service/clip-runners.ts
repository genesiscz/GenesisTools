import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { buildActivity } from "../activity";
import { askedBy, heldForLimit } from "../ai-uses";
import { AUDIENCES } from "../audience/levels";
import { hearAgain } from "../caption-hear";
import type { Clip } from "../clip";
import { lastChangeOf } from "../clip-exports";
import { proposeAndGuard, proposeForMovie, viewersOf } from "../clip-proposals";
import { transcribeArgs, transcriptionFailed } from "../clip-words";
import { cutCandidate } from "../cut";
import { type Actor, actorSchema } from "../decision";
import { exportClip } from "../export-clip";
import { readFacts } from "../facts";
import { cleanTranscript } from "../heard-words";
import { notesPathFor } from "../notes";
import { askNotes, NOTE_KINDS } from "../notes-ask";
import { pairMovies } from "../pair";
import { pairEarlier } from "../pair-clips";
import { transcriptPathFor } from "../paths";
import { loadSettings } from "../prepare/settings";
import { isRendered, planPreview, renderPreview } from "../preview";
import { noteStageMovie } from "../stage-movie";
import { type FirstRequest, makeTitles, sendsOf, titlesPathFor } from "../titles";
import { trackThing } from "../tracked";
import { followMove } from "../trim";
import { addChat } from "./chat-watch";
import type { HandlerDeps } from "./handlers";
import type { JobContext } from "./job-runners";
import type { JobQueue } from "./jobs";
import { hasWords } from "./overview";
import type { Changed } from "./protocol";
import { assertMayWait, type WaitingChange, waitingChange } from "./scan-first";
import { transcribeByItselfQuietly } from "./transcribe-handlers";

const { log } = logger.scoped("clips-service");
const clipId = z.string().min(1);
const NOTE_WORDS = { cards: "words to explain", voice: "an inner voice", claims: "the claims to check" } as const;

/**
 * The work behind each kind of clip job. It gets only what the job file holds, and reads the clip when it starts: a job
 * can wait for hours, and another service than the one that was asked can run it.
 */
export function registerClipRunners({
    jobs,
    changed,
    deps,
    clipOf,
    checkPlans,
    prepareClip,
    putIn,
}: {
    jobs: JobQueue;
    changed: (change: Changed) => void;
    deps: HandlerDeps;
    /** Throws an error that names the clip when it is gone. */
    clipOf: (clipId: string) => Clip;
    /** A planned post of this clip that is another one now goes out no more. */
    checkPlans: (clipId: string, signal: AbortSignal) => Promise<void>;
    /** Looks for faces, texts and sounds, and chooses the layout and the effects. */
    prepareClip: (clip: Clip, by: Actor) => void;
    /** Puts in a change that waited for the scan. */
    putIn: (change: WaitingChange, signal: AbortSignal) => Promise<unknown>;
}): void {
    const told = (id: string) => {
        changed({ what: "clip", id });
        return { clipId: id };
    };
    const askedAgain = async (movie: string) => {
        if (readFacts(movie)) {
            await proposeForMovie(movie);
        }
    };

    jobs.handle("recording.open", z.object({ url: z.string() }), async ({ url }, { signal, by, progress }) => {
        progress(null, "Its moments are being found.");
        const { vod } = await buildActivity({ url, signal });
        changed({ what: "recording", id: vod.id });
        addChat(jobs, vod.id, by);

        if (by.kind === "person") {
            await transcribeByItselfQuietly(jobs, vod.id);
        }

        return { vodId: vod.id };
    });
    const chatSchema = z.object({ url: z.string(), fromSec: z.number().optional(), toSec: z.number().optional() });
    jobs.handle("recording.chat", chatSchema, async (range, { signal, progress }) => {
        progress(null, "Its chat is being loaded.");
        const { vod } = await deps.loadChat({ ...range, signal });
        changed({ what: "recording", id: vod.id });
        return { vodId: vod.id };
    });
    const cutSchema = z.object({
        ...{ vodId: z.string(), candidateId: z.string(), exact: z.boolean(), quality: z.string().optional() },
        by: actorSchema,
    });
    jobs.handle("clip.cut", cutSchema, async ({ vodId, candidateId, ...how }, { signal }) => {
        // Never transcribes: a person asks for that with clip.transcribe.
        const { clip } = await cutCandidate({ id: candidateId, ...how, transcribe: false, signal });
        changed({ what: "recording", id: vodId });

        // A bare cut is no upright clip yet. One that was cut before keeps what somebody made of it.
        if (!readFacts(clip.movie)) {
            prepareClip(clip, how.by);
        }

        return told(clip.id);
    });
    const scan = (movie: string, { signal, progress }: Pick<JobContext, "signal" | "progress">) =>
        deps.scan({ movie, matte: true, signal, onProgress: (done) => progress(done / 100) });
    const scanSchema = z.object({ clipId, change: waitingChange.optional() });
    jobs.handle("clip.scan", scanSchema, async ({ clipId: id, change }, { signal, progress }) => {
        const { movie } = clipOf(id);

        if (change) {
            assertMayWait(change);
        }

        // A second change that waited finds the scan of the first one.
        if (!change || !readFacts(movie)) {
            await scan(movie, { signal, progress });
            told(id);
        }

        // The scan is good also when what waited for it cannot stand in the clip, so its reason comes at the end.
        const refused = change
            ? await putIn(change, signal).then(
                  () => null,
                  (error: unknown) => ({ error })
              )
            : null;
        signal.throwIfAborted();

        try {
            // The scan is done and saved; the head is for the card only.
            await deps.prepare.cutout(movie, { signal, progress: () => undefined });
        } catch (error) {
            signal.throwIfAborted();
            log.warn({ error, clip: id }, "no head for the card of a clip");
        }

        if (refused) {
            told(id);
            throw refused.error;
        }

        return told(id);
    });
    const clickSchema = z.looseObject({
        ...{ clipId, x: z.number(), y: z.number(), atSec: z.number(), size: z.number().optional() },
        forSec: z.number().optional(),
    });
    jobs.handle("clip.point", clickSchema, async ({ clipId: id, ...click }, { signal, progress }) => {
        const { movie } = clipOf(id);

        if (!readFacts(movie)) {
            await scan(movie, { signal, progress });
        }

        await trackThing(movie, click, { signal });
        await proposeForMovie(movie);
        return told(id);
    });
    jobs.handle("clip.propose", z.object({ clipId }), async ({ clipId: id }) => {
        await proposeAndGuard(clipOf(id).movie);
        return told(id);
    });
    jobs.handle("clip.transcribe", z.object({ clipId }), async ({ clipId: id }, { signal }) => {
        const clip = clipOf(id);

        // A clip that has words already is heard again, because they are broken. Its own words are never overwritten.
        if (hasWords(clip.movie)) {
            await hearAgain({
                movie: clip.movie,
                durationSec: clip.durationSec,
                language: clip.language,
                load: await loadSettings(),
                run: async (heardArgs) => {
                    const heard = await deps.transcribe(heardArgs, signal);
                    signal.throwIfAborted();

                    if (!heard.success) {
                        throw transcriptionFailed(heard.stderr);
                    }

                    return heard;
                },
            });

            if (readFacts(clip.movie)) {
                await scan(clip.movie, { signal, progress: () => {} });
                await askedAgain(clip.movie);
            }

            return told(id);
        }

        const args = transcribeArgs(clip.movie, clip.language, await loadSettings());
        const result = await deps.transcribe(args, signal);
        signal.throwIfAborted();

        if (!result.success || !hasWords(clip.movie)) {
            throw transcriptionFailed(result.stderr);
        }

        await followMove(clip, [transcriptPathFor(clip.movie)]);
        cleanTranscript(clip.movie, clipOf(id).durationSec);
        return told(id);
    });
    const titlesSchema = z.object({ clipId, again: z.boolean().optional() });
    jobs.handle("clip.titles", titlesSchema, async ({ clipId: id, again }, { signal, by }) => {
        const clip = clipOf(id);
        const { durationSec, movie } = clip;
        const door = (first: FirstRequest) =>
            deps.titleDoor({
                use: "titles",
                purpose: `Titles for the clip "${clip.title}".`,
                sends: sendsOf(first),
                counted: null,
                ...askedBy(by, "the Clips window, page Clips"),
                signal,
            });
        await makeTitles({ movie, clip, durationSec, again, door, signal }).catch((error) => {
            throw heldForLimit(error, by);
        });
        await followMove(clip, [titlesPathFor(movie)]);
        return { ...told(id), path: titlesPathFor(movie) };
    });
    const pairSchema = z.object({ clipId, others: z.array(clipId).min(1), as: z.string().optional() });
    jobs.handle("clip.pair", pairSchema, async ({ clipId: id, others, as }, { signal }) => {
        const { movie } = clipOf(id);
        const [other, ...more] = others.map((item) => clipOf(item).movie);

        if (as === "earlier-try") {
            await pairEarlier({ movie, earlier: other });
        } else {
            await pairMovies({ movie, other, more, signal });
        }

        await askedAgain(movie);
        return told(id);
    });
    jobs.handle(
        "clip.notes",
        z.object({ clipId, kind: z.enum(NOTE_KINDS) }),
        async ({ clipId: id, kind }, { signal, by }) => {
            const clip = clipOf(id);
            const { movie, durationSec } = clip;
            const viewers = viewersOf(clip.source.chat);
            const door = (first: FirstRequest) =>
                deps.titleDoor({
                    use: "notes",
                    purpose: `It asks for ${NOTE_WORDS[kind]} for "${clip.title}".`,
                    sends: sendsOf(first),
                    counted: null,
                    ...askedBy(by, "the Clips window, page Clips"),
                    signal,
                });
            await askNotes({ kind, movie, clip, durationSec, viewers, door, signal }).catch((error) => {
                throw heldForLimit(error, by);
            });
            await followMove(clip, [notesPathFor(movie)]);
            await askedAgain(movie);
            return told(id);
        }
    );
    const exportSchema = z.object({
        ...{ clipId, variant: z.string().optional() },
        audience: z.enum(AUDIENCES).optional(),
    });
    jobs.handle("clip.export", exportSchema, async ({ clipId: id, variant, audience }, { signal }) => {
        await deps.loadFullQuality(id, signal);
        const made = await exportClip({ clip: clipOf(id), variant, atLeast: audience, deps, signal });
        const answer = { ...told(id), ...made };
        await checkPlans(id, signal);
        return answer;
    });
    const previewSchema = z.object({ clipId, proposalId: z.string().optional() });
    jobs.handle("clip.preview", previewSchema, async ({ clipId: id, proposalId }, { signal }) => {
        const plan = await planPreview(clipOf(id), proposalId);
        // A change while it renders is not in the file, so the file does not count as the clip of then.
        const asOf = lastChangeOf(clipOf(id));

        if (!isRendered(plan)) {
            await renderPreview(plan, deps.renderExport, signal);
        }

        // The whole clip as it is now is what the pages play.
        if (!proposalId) {
            noteStageMovie(clipOf(id), plan, asOf);
            changed({ what: "clip", id });
        }

        return { clipId: id, path: plan.movie };
    });
    jobs.handle("clip.quality", z.object({ clipId }), async ({ clipId: id }, { signal }) => {
        await deps.loadFullQuality(id, signal);
        return told(id);
    });
}
