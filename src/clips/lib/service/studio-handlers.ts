import { everyPercent } from "@genesiscz/utils/ai/local/artifacts/model-files";
import { openOrders } from "@genesiscz/utils/ai/media/drive";
import { finishOrder } from "@genesiscz/utils/ai/media/make";
import { billItem, type MediaOrder, type OrderState } from "@genesiscz/utils/ai/media/order";
import { endYes, giveYes, stopOrder } from "@genesiscz/utils/ai/media/person";
import { readOrder } from "@genesiscz/utils/ai/media/store";
import { assertPersonConsent, personConsent } from "@genesiscz/utils/ai/voices/consent";
import { forgetVoice } from "@genesiscz/utils/ai/voices/learn";
import { voiceLearner } from "@genesiscz/utils/ai/voices/learners";
import { getLearnedVoice } from "@genesiscz/utils/ai/voices/store";
import { logger } from "@genesiscz/utils/logger";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { z } from "zod";
import type { Actor } from "../decision";
import { buildVideo, clipIdOf, planBuild } from "../studio/build";
import { videoNeeds } from "../studio/check";
import { openDoor } from "../studio/door";
import { DRAWINGS } from "../studio/drawings";
import { addFound } from "../studio/found";
import { freeParts, needOf, nextTake } from "../studio/make";
import { billOf, type Need, type OrderDoor, UNTIL, type Until } from "../studio/needs";
import { endGoneOrders, GONE, isWanted, placeOf } from "../studio/orders";
import { needRow, studioDetail } from "../studio/overview";
import {
    type LearnerOf,
    learnerOfWay,
    learnKey,
    learnOwnVoice,
    mayLearn,
    ownVoiceLanguage,
    ownVoiceState,
    removeLearningFiles,
} from "../studio/own-voice";
import { acceptExtras, giveVerdict, pickTake, type ScriptChange, setScript } from "../studio/script";
import { addFact, addSource, type LoadPage, loadPage } from "../studio/sources";
import { stillOfShot } from "../studio/stills";
import { listSeries, listVideos, newVideo, readVideo } from "../studio/store";
import type { StudioVideo } from "../studio/types";
import { downloadOf, offersWithModel } from "../studio/voice-model";
import { studioVoices } from "../studio/voices";
import type { HandlerContext } from "./handlers";
import { isOpen, type SavedJob } from "./job-store";
import type { JobQueue } from "./jobs";
import { type Changed, CLIPS_ERRORS } from "./protocol";
import type { learnVoiceParams } from "./studio-protocol";

const { log } = logger.scoped("clips-service");

/** What reaches outside this process. A test has its own, so nothing is loaded, spoken or paid there. */
export interface StudioDeps {
    openDoor(): Promise<OrderDoor>;
    loadPage: LoadPage;
    /** The model of a voice that has to be on this Mac first. */
    download: typeof downloadOf;
    /** What learns a voice from a recording. */
    learner: LearnerOf;
}
export const LIVE_STUDIO: StudioDeps = { openDoor, loadPage, download: downloadOf, learner: voiceLearner };

async function answered<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        throw error instanceof RpcError
            ? error
            : new RpcError(CLIPS_ERRORS.refused, error instanceof Error ? error.message : String(error));
    }
}

/**
 * A part by its name, never the order itself. What it costs is read anew when it starts, so a file in jobs/ cannot make
 * the app pay for something.
 */
const partParams = z
    .object({
        videoId: z.string(),
        scene: z.string(),
        part: z.string(),
        until: z.enum(UNTIL),
        take: z.number().int().positive().optional(),
        /** A person said yes to its bill. */
        costs: z.boolean(),
        /** A service makes it, and this Mac only waits. */
        beside: z.boolean(),
    })
    .strict();
/** An order that was sent and that a stop left open. */
const orderParams = z.object({ videoId: z.string(), orderId: z.string(), beside: z.literal(true) }).strict();
const buildParams = z.object({ videoId: z.string(), confirmed: z.boolean(), reviewed: z.string().optional() }).strict();
const voiceParams = z.object({ provider: z.string(), model: z.string() }).strict();
type LearnParams = z.infer<typeof learnVoiceParams>;

async function makePart(
    asked: z.infer<typeof partParams> | z.infer<typeof orderParams>,
    openDoor: StudioDeps["openDoor"],
    signal: AbortSignal
): Promise<MediaOrder> {
    if ("orderId" in asked) {
        const order = readOrder(asked.orderId);

        // It waited for the limit or for its time, and the words can be others by now.
        return order.state === "queued" && !isWanted(order)
            ? stopOrder(order.id, { text: GONE })
            : finishOrder(order.id, { app: "clips", signal });
    }

    const { take, costs, beside: _beside, ...name } = asked;
    const door = await openDoor();
    const { wish, state, why, waitsForModel } = needOf(name, door);

    if (wish.costs !== "free" && !costs) {
        throw new Error("This part costs something now, so a person has to say yes to its bill first");
    }

    // Nothing is ordered for a voice that cannot speak here: the engine would name it by its id.
    if (state === "asks" && waitsForModel) {
        throw new Error(why ?? "This voice cannot speak on this Mac");
    }

    if (state === "claims-open") {
        throw new Error(why ?? "Nobody has said yes to this sentence");
    }

    return door.make({ ...wish, ...(take ? { take } : {}) }, signal);
}

const OPEN: ReadonlySet<OrderState> = new Set(["queued", "sending", "running"]);
/** One job for one order. Two orders of one place, as an old take and a new one, both go on. */
const orderKey = (id: string) => `studio.part ${id}`;
/** A paid request that is on its way can take a while to answer. */
const STOP_WAIT_MS = 120_000;

/** No later process sends this order. The yes ends at once; the order says so as soon as its job has left it. */
async function endOrder(id: string): Promise<void> {
    await endYes(readOrder(id));
    void stopOrder(id, { waitMs: STOP_WAIT_MS }).catch((error) => log.warn({ error, id }, "a stop was not saved"));
}

/** A person stopped the job of a part. What was never sent is not sent by any later service, and he is asked again first. */
export async function stopStudioPart({ job, params }: SavedJob, deps: StudioDeps): Promise<void> {
    if (job.kind !== "studio.part") {
        return;
    }

    const byOrder = orderParams.safeParse(params);

    if (byOrder.success) {
        await endOrder(byOrder.data.orderId);
        return;
    }

    const { take, costs: _costs, beside: _beside, ...name } = partParams.parse(params);
    const need = videoNeeds(readVideo(name.videoId), await deps.openDoor(), name.until).find(
        ({ scene, part }) => scene === name.scene && part === name.part
    );

    // Without the part its words are gone, and with them its order: see endGoneOrders.
    if (need && need.wish.costs !== "free") {
        await endYes(billItem({ ...need.wish, ...(take ? { take } : {}) }));
    }

    if (need?.order && OPEN.has(need.order.state)) {
        await endOrder(need.order.id);
    }
}

const PART_TITLES: Record<string, string> = { voice: "Voice", picture: "Picture", motion: "Movement" };
const titleOf = ({ scene, part }: Pick<Need, "scene" | "part">) =>
    `${PART_TITLES[part.split("/").at(-1) ?? ""] ?? part} of sentence ${scene}`;

export function studioHandlers({
    jobs,
    changed,
    deps,
}: {
    jobs: JobQueue;
    changed: (notice: Changed) => void;
    deps: StudioDeps;
}) {
    const detail = async (video: StudioVideo, until?: Until) => studioDetail(video, await deps.openDoor(), until);
    const settled = async (change: Promise<StudioVideo>) => {
        const video = await change;
        changed({ what: "studio", id: video.id });
        return detail(video);
    };
    jobs.handle("studio.part", z.union([partParams, orderParams]), async (asked, { signal }) => {
        const order = await makePart(asked, deps.openDoor, signal);
        changed({ what: "studio", id: asked.videoId });

        if (order.state !== "ready") {
            throw new Error(order.why?.text ?? `The part is ${order.state}`);
        }

        return { path: order.file?.path };
    });
    jobs.handle("studio.build", buildParams, async ({ videoId, confirmed, reviewed }, { signal, progress }) => {
        const door = await deps.openDoor();
        const { clip } = await buildVideo({ videoId, door, signal, progress, confirmed, reviewed });
        changed({ what: "studio", id: videoId });
        changed({ what: "clip", id: clip.id });
        return { clipId: clip.id, path: clip.movie };
    });

    jobs.handle("voice.load", voiceParams, async ({ provider, model }, { signal, progress }) => {
        const download = deps.download(provider);

        if (!download) {
            throw new Error(`The voice model ${provider}/${model} has nothing to load`);
        }

        await download.load({ signal, onBytes: everyPercent((share) => progress(share)) });
        changed({ what: "studio", id: null });
        return {};
    });

    /** One job for each part. A voice of this Mac waits in the one heavy lane, an order at a service beside it. */
    const startParts = (
        { videoId, until, by }: { videoId: string; until: Until; by: Actor },
        needs: readonly Need[],
        door: OrderDoor
    ): string[] =>
        needs.map((need) => {
            const offer = door.offers.find(
                ({ provider, model }) => provider === need.wish.provider && model === need.wish.model
            );
            return jobs.add({
                kind: "studio.part",
                ...(need.order && OPEN.has(need.order.state) ? { key: orderKey(need.order.id) } : {}),
                label: titleOf(need),
                target: { clipId: clipIdOf({ id: videoId }), url: `${videoId}/${need.scene}/${need.part}` },
                params: {
                    videoId,
                    scene: need.scene,
                    part: need.part,
                    until,
                    costs: need.wish.costs !== "free",
                    beside: need.wish.costs !== "free" && !offer?.heavy,
                } satisfies z.infer<typeof partParams>,
                by,
            }).id;
        });

    /** Per video, the question about a hand edit that was shown last, so that a yes is for that one. */
    const shownQuestions = new Map<string, string>();

    return {
        "studio.list": () => ({
            videos: listVideos().map(({ id, question, revision, series, scenes, built }) => ({
                id,
                question,
                revision,
                series: series.id,
                language: series.language,
                sentences: scenes.length,
                clipId: built?.clipId ?? null,
            })),
            series: listSeries(),
            drawings: DRAWINGS.map(({ id, title, values }) => ({
                id,
                title,
                values: z.toJSONSchema(values, { io: "input" }),
            })),
        }),
        "studio.new": ({
            series = "science",
            ...wanted
        }: {
            question: string;
            series?: string;
            id?: string;
            language?: string;
            voice?: string;
        }) => answered(() => settled(newVideo({ series, ...wanted }))),
        "studio.get": ({ videoId, until }: { videoId: string; until?: Until }) =>
            answered(async () => detail(readVideo(videoId), until)),
        "studio.set": (params: { videoId: string; revision: number; change: ScriptChange }, { by }: HandlerContext) =>
            answered(() => settled(setScript({ ...params, isPerson: () => by().kind === "person" }))),
        "studio.source": ({ videoId, url }: { videoId: string; url: string }, { signal }: { signal: AbortSignal }) =>
            answered(() =>
                settled(addSource({ videoId, url, load: deps.loadPage, signal }).then(({ video }) => video))
            ),
        "studio.fact": (params: { videoId: string; source: string; says: string; quote: string; id?: string }) =>
            answered(() => settled(addFact(params).then(({ video }) => video))),
        "studio.find": (
            { licenceText, ...params }: Omit<Parameters<typeof addFound>[0], "licenceText"> & { licenceText?: string },
            { signal }: { signal: AbortSignal }
        ) => answered(() => settled(addFound({ ...params, licenceText: licenceText ?? params.licence }, signal))),
        "studio.verdict": ({
            confirmed: _confirmed,
            ...params
        }: {
            videoId: string;
            scene: string;
            key: string;
            holds: boolean;
            confirmed: true;
        }) => answered(() => settled(giveVerdict({ ...params, by: "person" }))),
        "studio.accept": ({ videoId, key }: { videoId: string; key: string; confirmed: true }) =>
            answered(() => settled(acceptExtras({ videoId, key }))),
        "studio.still": (params: { videoId: string; scene: string; shot?: string; atSec?: number; width?: number }) =>
            answered(async () => stillOfShot({ ...params, door: await deps.openDoor() })),
        "studio.make": (
            { videoId, until = "draft", only }: { videoId: string; until?: Until; only?: string[] },
            { by }: HandlerContext
        ) =>
            answered(async () => {
                const door = await deps.openDoor();
                const needs = videoNeeds(readVideo(videoId), door, until).filter(
                    ({ scene }) => !only || only.includes(scene)
                );
                const { wishes, maxUsd, quotaAccounts, fingerprint } = billOf(needs);
                const parts = needs.filter(({ wish }) => wishes.includes(wish)).map(needRow);
                return {
                    jobs: startParts({ videoId, until, by: by() }, freeParts(needs), door),
                    bill: parts.length > 0 ? { parts, maxUsd, quotaAccounts, fingerprint } : null,
                };
            }),
        "studio.yes": (
            {
                videoId,
                until = "draft",
                fingerprint,
            }: { videoId: string; until?: Until; fingerprint: string; confirmed: true },
            { by }: HandlerContext
        ) =>
            answered(async () => {
                const door = await deps.openDoor();
                const needs = videoNeeds(readVideo(videoId), door, until);
                const { wishes } = billOf(needs);
                await giveYes(wishes, fingerprint);
                return {
                    jobs: startParts(
                        { videoId, until, by: by() },
                        needs.filter(({ wish }) => wishes.includes(wish)),
                        door
                    ),
                };
            }),
        "studio.voices": ({ language }: { language: string }) =>
            answered(async () => ({ voices: await studioVoices({ language, find: deps.download }) })),
        "studio.loadVoice": (
            { provider, model }: { provider: string; model: string; confirmed: true },
            { by }: HandlerContext
        ) =>
            answered(async () => {
                const offer = offersWithModel().find((row) => row.provider === provider && row.model === model);

                if (!offer) {
                    throw new Error(`No voice needs a model of ${provider}/${model}`);
                }

                const job = jobs.add({
                    kind: "voice.load",
                    key: `voice.load:${provider}/${model}`,
                    label: `Loading the voice model ${offer.title}`,
                    target: { url: `${provider}/${model}` },
                    params: { provider, model } satisfies z.infer<typeof voiceParams>,
                    by: by(),
                });
                return { jobId: job.id };
            }),
        "studio.ownVoice": () => answered(() => ownVoiceState(deps.learner)),
        "studio.learnVoice": (params: LearnParams, { by }: HandlerContext) =>
            answered(async () => {
                const actor = by();
                // The gate before this handler refused everybody but a person in the window.
                const agent = actor.kind === "agent" ? (actor.name ?? "an agent") : null;
                const consent = personConsent({ kind: params.consent, sendsTo: params.sendsTo, agent });
                const { recording, name, way, loadsBytes } = params;
                const language = ownVoiceLanguage(params.language);
                const learner = learnerOfWay(way, deps.learner);
                assertPersonConsent(consent, learner.sendsTo);
                await mayLearn({ recording, way, loadsBytes, learner });
                const job = jobs.add({
                    kind: "voice.learn",
                    key: `voice.learn:${learnKey(recording, way)}`,
                    label: `Making the voice ${name}`,
                    target: { url: name },
                    by: actor,
                    // The path of the recording lives in this process only, and ends with the job.
                    run: async ({ signal, progress }) => {
                        const voice = await learnOwnVoice({
                            recording,
                            name,
                            language,
                            way,
                            consent,
                            loadsBytes,
                            signal,
                            progress,
                            learner,
                        });
                        changed({ what: "studio", id: null });
                        const rows = await studioVoices({ language, find: deps.download });
                        return { voice: rows.find((row) => row.learned?.id === voice.id) };
                    },
                });
                return { jobId: job.id };
            }),
        "studio.forgetVoice": ({ id }: { id: string; confirmed: true }) =>
            answered(async () => {
                await forgetVoice(id, deps.learner(getLearnedVoice(id).provider));
                changed({ what: "studio", id: null });
                return {};
            }),
        "studio.removeLearningFiles": (_: { confirmed: true }) =>
            answered(async () => {
                if (jobs.list().some((job) => job.kind === "voice.learn" && isOpen({ job }))) {
                    throw new Error("A voice is being made with these files. Wait until it is ready, or stop it.");
                }

                await removeLearningFiles(deps.learner);
                changed({ what: "studio", id: null });
                return {};
            }),
        "studio.again": (
            { videoId, scene, part }: { videoId: string; scene: string; part: string },
            { by }: HandlerContext
        ) =>
            answered(async () => {
                const name = { videoId, scene, part, until: "draft" as const };
                const { take } = nextTake(name, await deps.openDoor());
                const job = jobs.add({
                    kind: "studio.part",
                    label: `${titleOf({ scene, part })}, again`,
                    target: { clipId: clipIdOf({ id: videoId }), url: `${videoId}/${scene}/${part}` },
                    params: { ...name, take, costs: false, beside: false } satisfies z.infer<typeof partParams>,
                    by: by(),
                });
                return { jobId: job.id };
            }),
        "studio.pick": (params: { videoId: string; scene: string; part: string; orderId: string }) =>
            answered(() => settled(pickTake(params))),
        "studio.build": ({ videoId, confirmed }: { videoId: string; confirmed?: true }, { by }: HandlerContext) =>
            answered(async () => {
                const door = await deps.openDoor();
                const { video, clipId, ask, reviewed } = await planBuild({ videoId, door });

                // A yes is for the question that the window showed. When a build would do something else by now, the
                // person is asked again.
                if (ask && (!confirmed || shownQuestions.get(videoId) !== reviewed)) {
                    shownQuestions.set(videoId, reviewed);
                    return { status: "confirm" as const, clipId, ...ask };
                }

                const job = jobs.add({
                    kind: "studio.build",
                    label: `Building "${video.question}"`,
                    target: { clipId },
                    params: {
                        videoId,
                        confirmed: confirmed ?? false,
                        ...(ask ? { reviewed } : {}),
                    } satisfies z.infer<typeof buildParams>,
                    by: by(),
                });
                return { status: "started" as const, jobId: job.id, clipId };
            }),
    };
}

/**
 * After a start: an order of a video that an ended service left open goes on, and is never sent twice. One that was not sent
 * yet goes on only while its script still wants it.
 */
export async function resumeStudioOrders(jobs: JobQueue): Promise<void> {
    for (const videoId of new Set(openOrders("clips/").map((order) => placeOf(order).videoId))) {
        await endGoneOrders(videoId);
    }

    for (const order of openOrders("clips/")) {
        const { videoId, scene, part } = placeOf(order);
        jobs.add({
            kind: "studio.part",
            key: orderKey(order.id),
            label: `${titleOf({ scene, part })} goes on`,
            target: { clipId: clipIdOf({ id: videoId }), url: `${videoId}/${scene}/${part}` },
            params: { videoId, orderId: order.id, beside: true } satisfies z.infer<typeof orderParams>,
            by: { kind: "app", name: null, session: null },
        });
    }
}
