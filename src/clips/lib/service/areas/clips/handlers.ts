import { basename } from "node:path";
import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { z } from "zod";
import { type Clip, changeClip, clipRows, movieGone, readClip } from "../../../clip";
import { clipCards } from "../../../clip-cards";
import { decideClip } from "../../../clip-decision";
import { hasFreshExport } from "../../../clip-exports";
import { nameOf } from "../../../clip-name";
import { addGameStill, lacksGame } from "../../../cover";
import { type Actor, actorSchema } from "../../../decision";
import { readSavedFacts } from "../../../facts";
import { findMovie, movieLost, movieMissing } from "../../../movie-back";
import { knownHoles, movieHoles } from "../../../movie-holes";
import { kindOfUrl } from "../../../sites";
import { levelsOf, savedLevels } from "../../../trim-levels";
import { CardFiller } from "../../card-filler";
import type { HandlerContext, HandlerDeps } from "../../handlers";
import { streamName } from "../../job-names";
import { exportAfterKeep } from "../../job-rules";
import { isOpen, type SavedJob } from "../../job-store";
import type { JobQueue } from "../../jobs";
import { type Changed, CLIPS_ERRORS, type clipsApi } from "../../protocol";
import { answered } from "../../tune-handlers";

const A_CHANNEL = "This is a channel and no clip. Follow the streamer to get clips of his streams.";
const NO_ADDRESS = "Give the address of a clip or of a recording from Twitch, Kick or YouTube.";
const isExportOf = ({ job }: SavedJob, clipId: string) => job.kind === "clip.export" && job.target.clipId === clipId;
/** A recording that somebody drops as a file is no clip: its scan alone would run for hours. */
const LONGEST_SEC = 600;
type ClipsMethodName = "clip.add" | "clip.list" | "clip.decide" | "clip.cover" | "clip.movie.find" | "clip.movie.load";

/** Every clip as a card, and what a person says about one. */
export function clipAreaHandlers({
    jobs,
    clipOf,
    changed,
    deps,
    prepareClip,
}: {
    jobs: JobQueue;
    clipOf: (clipId: string) => Clip;
    changed: (change: Changed) => void;
    deps: Pick<HandlerDeps, "addClip" | "canExport" | "loadMovieAgain" | "prepare">;
    /** Every step of a clip that is there now. */
    prepareClip: (clip: Clip, by: Actor) => void;
}): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, ClipsMethodName> {
    const told = () => changed({ what: "clip", id: null });
    const hills = new CardFiller(told, {
        lacks: ({ sound }) => sound === null,
        make: async (movie) => {
            if (savedLevels(movie)) {
                return false;
            }

            await jobs.register.beside({ what: "Draws the hills of old clips" }, (signal) => levelsOf(movie, signal));
            return true;
        },
    });
    const games = new CardFiller(told, {
        // Only the file beside the movie says by which rule its picture was chosen, and `make` reads it once.
        lacks: ({ cover }) => cover !== null,
        make: async (movie) => {
            if (!lacksGame(movie)) {
                return false;
            }

            const cover = await jobs.register.beside({ what: "Looks for the games of old clips" }, (signal) =>
                addGameStill(movie, signal)
            );
            return cover !== null;
        },
    });
    const lost = new CardFiller(told, {
        lacks: () => true,
        make: async (movie) => {
            if (knownHoles(movie)) {
                return false;
            }

            const holes = await jobs.register.beside({ what: "Looks for missing parts of old clips" }, (signal) =>
                movieHoles(movie, signal)
            );
            return (holes ?? []).length > 0;
        },
    });
    const card = (clipId: string) => {
        const [clip] = clipCards([readClip(clipId)], jobs);
        return { clip };
    };
    const movieSchema = z.object({
        clipId: z.string(),
        by: actorSchema.default({ kind: "app", name: null, session: null }),
    });
    jobs.handle("clip.movie", movieSchema, async ({ clipId, by }, { signal }) => {
        const before = readClip(clipId);
        const hadHoles = movieLost(before) !== null;
        const clip = await deps.loadMovieAgain(clipId, { signal });

        // What was seen and heard in the old file is not what this one shows. His own changes stay in the clip.
        if (hadHoles && readSavedFacts(clip.movie)) {
            const target = { clipId };
            jobs.add({ kind: "clip.scan", label: `Looks at ${clip.title} again`, target, params: { clipId }, by });
            jobs.add({ kind: "clip.propose", label: `New ideas for ${clip.title}`, target, params: { clipId }, by });
        }

        changed({ what: "clip", id: clipId });
        return { clipId };
    });
    const addSchema = z.object({
        ...{ path: z.string().optional(), url: z.string().optional(), streamer: z.string().optional() },
        by: actorSchema,
    });
    jobs.handle("clip.add", addSchema, async ({ path, url, streamer, by }, { signal }) => {
        const how = { streamer, by, mostSec: LONGEST_SEC, transcribe: false, interactive: false, signal };
        const { clip } = await deps.addClip({ input: path ?? url ?? "", ...how });
        prepareClip(clip, by);
        changed({ what: "clip", id: clip.id });
        return { clipId: clip.id };
    });
    return {
        "clip.add": ({ path, url, streamer }, { by }) => {
            deps.prepare.requireApp();
            const kind = url ? kindOfUrl(url) : "clip";

            if (url && kind === "recording") {
                const label = `Finding the moments of ${streamName(url)}`;
                return { job: jobs.add({ kind: "recording.open", label, target: { url }, params: { url }, by: by() }) };
            }

            if (kind !== "clip") {
                throw new RpcError(CLIPS_ERRORS.refused, kind === "channel" ? A_CHANNEL : NO_ADDRESS);
            }

            const target = { url: path ?? url };
            const label = path ? `Adding ${basename(path)}` : "Loading the clip";
            const params = { ...(path ? { path } : { url }), streamer, by: by() };
            return { job: jobs.add({ kind: "clip.add", label, target, params, by: by() }) };
        },
        "clip.list": () => {
            const rows = clipRows();
            const clips = rows.flatMap((row) => (row.ok ? [row.value] : []));
            const cards = clipCards(
                clips.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
                jobs
            );
            return {
                clips: games.see(hills.see(lost.see(cards))),
                unreadable: rows.flatMap((row) => (row.ok ? [] : [{ path: row.path, why: row.why }])),
            };
        },
        "clip.decide": ({ clipId, is }, { by }) => {
            clipOf(clipId);
            const clip = decideClip(clipId, is, by());
            const own = jobs.saved().filter((saved) => saved.idle && isOpen(saved) && isExportOf(saved, clipId));

            // The movie is ready when he comes to post, and it starts late, because he may still change the clip.
            if (is === "kept" && !movieGone(clip) && deps.canExport() && !hasFreshExport(clip)) {
                jobs.add({ ...exportAfterKeep(clipId, by(), Date.now()), label: `Exporting ${nameOf(clip)}` });
            }

            if (is !== "kept") {
                for (const { job } of own) {
                    jobs.cancel(job.id);
                }
            }

            changed({ what: "clip", id: clipId });
            return card(clipId);
        },
        "clip.cover": ({ clipId, poster }) => {
            clipOf(clipId);
            changeClip(clipId, () => ({ cover: poster ? "poster" : "cutout" }));
            changed({ what: "clip", id: clipId });
            return card(clipId);
        },
        "clip.movie.find": ({ clipId, path }, { signal }) =>
            answered(async () => {
                clipOf(clipId);
                await findMovie(clipId, path, signal);
                changed({ what: "clip", id: clipId });
                return card(clipId);
            }),
        "clip.movie.load": ({ clipId }, { by }) => {
            const clip = clipOf(clipId);
            const whyNot = (movieMissing(clip) ?? movieLost(clip))?.whyNot;

            if (whyNot) {
                throw new RpcError(CLIPS_ERRORS.refused, whyNot);
            }

            return {
                job: jobs.add({
                    kind: "clip.movie",
                    label: `Loading the movie of ${nameOf(clip)} again`,
                    target: { clipId },
                    params: { clipId, by: by() },
                    by: by(),
                }),
            };
        },
    };
}
