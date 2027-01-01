import { heldBeside } from "@genesiscz/utils/ai/media/gate";
import { listOrders, readLimit } from "@genesiscz/utils/ai/media/store";
import { voiceLabel } from "@genesiscz/utils/ai/voices/own-voice";
import { z } from "zod";
import { clipIdOf, movieOf } from "./build";
import { checkVideo, videoNeeds } from "./check";
import { SEEN } from "./evidence";
import { extrasNow, isAccepted } from "./extras";
import { billOf, NEED_STATES, type Need, type OrderDoor, type Until } from "./needs";
import { creditsOf, madeByAiOf, movieState, postFaults } from "./post-rules";
import { type StudioVideo, studioVideoSchema } from "./types";

/** One row of what a video needs, as a window or an agent reads it. */
export const needRowSchema = z.object({
    scene: z.string(),
    part: z.string(),
    state: z.enum(NEED_STATES),
    why: z.string().nullable(),
    costs: z.enum(["free", "quota", "money"]),
    maxUsd: z.number().nullable(),
    credits: z.number().nullable(),
    orderId: z.string().nullable(),
    take: z.number().int().nullable(),
    /** The made takes of the part, when there is more than one. studio.set chooses one in the picked field of the sentence. */
    takes: z.array(z.object({ orderId: z.string(), take: z.number().int(), path: z.string() })).optional(),
    /** The made file and how long it is. */
    path: z.string().nullable(),
    seconds: z.number().nullable(),
    /** It waits for nothing but a model that is not on this Mac: said once for the video, not on each sentence. */
    waitsForModel: z.literal(true).optional(),
});
export type NeedRow = z.infer<typeof needRowSchema>;

export const needRow = ({ scene, part, state, why, wish, order, takes, waitsForModel }: Need): NeedRow => ({
    ...(takes ? { takes: takes.map(({ id, take, file }) => ({ orderId: id, take, path: file?.path ?? "" })) } : {}),
    scene,
    part,
    state,
    why,
    costs: wish.costs,
    maxUsd: wish.quote.maxUsd,
    credits: wish.quote.credits,
    orderId: order?.id ?? null,
    take: order?.take ?? null,
    path: order?.file?.path ?? null,
    seconds: order?.file?.seconds ?? null,
    ...(waitsForModel ? { waitsForModel } : {}),
});

export const studioDetailSchema = z.object({
    video: studioVideoSchema,
    /** The clip that a build makes; it may not be there yet. */
    clipId: z.string(),
    /** Whether the movie of the last build says what the script says now. "cut-off": a build runs or did not end. */
    movie: z.enum(["none", "cut-off", "old", "now"]),
    check: z.object({
        seconds: z.number(),
        notes: z.array(z.string()),
        scenes: z.array(
            z.object({
                scene: z.string(),
                say: z.string(),
                faults: z.array(z.object({ claim: z.string().nullable(), why: z.string() })),
                /**
                 * What code compared with the pages. "words": every word and every number of the sentence stands in its
                 * quotes. "numbers": only the numbers do. "nothing": it could compare nothing. All else is for a reader.
                 */
                seen: z.enum(SEEN),
                /** What code met and could not compare, in one sentence each. Nobody may take it for checked. */
                open: z.array(z.string()),
                /** The words of the voice, when they are more than another way to write the sentence. Both have to be read. */
                heard: z.string().nullable(),
                /** Of the words, the voice, the pictures and the pages. It goes back with the yes: see studio.verdict. */
                key: z.string(),
                /** The reading judge: does the passage of the page say this? A doubt of his makes "seen" "nothing". */
                read: z.object({ says: z.enum(["same", "less", "other"]), why: z.string() }).optional(),
                yes: z.enum(["judge", "person"]).nullable(),
            })
        ),
    }),
    /**
     * What is in the built movie beside its sentences: a music, a made picture, what somebody changed in the edit. A post needs
     * the yes of a person who watched it: see studio.accept. Null: nothing, or there is no movie yet.
     */
    extras: z.object({ key: z.string(), parts: z.array(z.string()), yes: z.boolean() }).nullable(),
    needs: z.array(needRowSchema),
    /** The name of the learned voice of the video, also when it is gone. Not there for another voice. */
    voiceName: z.string().optional(),
    /** Why the voice of the video cannot speak on this Mac, in one sentence. */
    voiceProblem: z.string().optional(),
    /** The most that the open parts would cost now. */
    maxUsd: z.number(),
    limit: z.object({ usd: z.number(), heldUsd: z.number() }),
    post: z.object({
        faults: z.array(z.object({ status: z.enum(["missing", "check"]), message: z.string() })),
        /** Lines that the text of the post has to carry. */
        credits: z.array(z.string()),
        madeByAi: z.object({ made: z.boolean(), reason: z.string().nullable() }),
    }),
});
export type StudioDetail = z.infer<typeof studioDetailSchema>;

function voiceOf({ series }: StudioVideo, door: OrderDoor) {
    const { provider, name } = series.voice;
    const label = voiceLabel(provider, name);
    const problem = door.unusable?.(series.voice)?.say;
    return { ...(label === name ? {} : { voiceName: label }), ...(problem ? { voiceProblem: problem } : {}) };
}

/** Everything that a window or an agent needs to know about a video. It is worked out each time and never saved. */
export async function studioDetail(video: StudioVideo, door: OrderDoor, until: Until = "draft"): Promise<StudioDetail> {
    const needs = videoNeeds(video, door, until);
    const extras = await extrasNow(video, movieOf(video));
    const limit = readLimit();
    return {
        video,
        clipId: clipIdOf(video),
        movie: movieState(video),
        check: checkVideo(video, needs),
        extras: extras && { ...extras, yes: isAccepted(video, extras) },
        needs: needs.map(needRow),
        ...voiceOf(video, door),
        maxUsd: billOf(needs).maxUsd,
        limit: { usd: limit.usd, heldUsd: heldBeside(listOrders(), limit) },
        post: {
            faults: postFaults(video, door.offers),
            credits: creditsOf(video, door.offers),
            madeByAi: madeByAiOf(video),
        },
    };
}
