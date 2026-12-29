import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { z } from "zod";
import { inEveryShape } from "../../../audience/in-shapes";
import { noteAsked, noteTurned } from "../../../audience/learned-words";
import { LETTER_WAYS } from "../../../audience/letter-ways";
import {
    isMixRendered,
    MIX_PREVIEW_SEC,
    mixPosterOf,
    planMixPreview,
    renderMixPreview,
} from "../../../audience/mix-preview";
import { videoAudience } from "../../../audience/of-video";
import { judgeWord } from "../../../audience/own-swears";
import { PICTURE_WAYS } from "../../../audience/picture-ways";
import { planDueAt, planGiveBack, planHow, planTurn, type Which } from "../../../audience/plan";
import { rudeWordsOf } from "../../../audience/rude-words";
import { forgetSet, listSets, saveSet, setNamed, valuesOfSet } from "../../../audience/sets";
import { shownAudience } from "../../../audience/shown";
import { SOUND_WAYS } from "../../../audience/sound-ways";
import { keepYourSound } from "../../../audience/your-sounds";
import { changeChannels } from "../../../channels";
import { nameOf } from "../../../clip-name";
import { type ClipState, openClip, type Plan } from "../../../clip-state";
import { bleep } from "../../../effects/bleep";
import { factsOf, readFacts } from "../../../facts";
import { type ParamValues, paramValuesSchema } from "../../../params";
import { findChannel, setAccountAudience } from "../../../publishing";
import { bare } from "../../../swears";
import type { HandlerContext, HandlerDeps } from "../../handlers";
import type { JobQueue } from "../../jobs";
import { CLIPS_ERRORS, type clipsApi } from "../../protocol";
import { type DoorParts, type Shape, shapeDoors } from "../../shape-doors";
import { answered } from "../../tune-handlers";

type AudienceMethod =
    | "audience.get"
    | "audience.turn"
    | "audience.how"
    | "audience.sets"
    | "audience.preview"
    | "audience.video"
    | "audience.account"
    | "audience.save"
    | "audience.forget"
    | "audience.learn";

const previewParams = z.object({
    clipId: z.string(),
    set: z.string().optional(),
    values: paramValuesSchema.optional(),
    word: z.string().optional(),
});

const named = ({ ids, at }: Which): Which | null => (ids || at ? { ids, at } : null);

/** They are about the time of one word, and a mix is for many. */
const ONE_WORD: ReadonlySet<string> = new Set(["span", "wider"]);
const shownWay = ({ id, title, uses = [] }: { id: string; title: string; uses?: readonly string[] }) => ({
    ...{ id, title },
    uses: [...uses],
});

/** A sound that he brings is copied, and the clip keeps its name. */
const kept = ({ file, ...values }: ParamValues): ParamValues =>
    typeof file === "string" && file.includes("/")
        ? { ...values, file: keepYourSound(file) }
        : { ...values, ...(file === undefined ? {} : { file }) };

export function audienceHandlers({
    jobs,
    deps,
    ...parts
}: DoorParts & {
    jobs: JobQueue;
    deps: Pick<HandlerDeps, "requireExporter" | "renderExport">;
}): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, AudienceMethod> {
    const doors = shapeDoors(parts);
    const { clipOf, changed } = parts;
    const make = (shape: Shape, plan: (state: ClipState) => Plan) =>
        answered(async () => {
            const { warnings } = await inEveryShape({ clip: clipOf(shape.clipId), format: shape.format }, plan);
            return doors.answer(shape, warnings);
        });
    jobs.handle("audience.preview", previewParams, async ({ clipId, ...wish }, { signal }) => {
        const plan = await planMixPreview(clipOf(clipId), wish);

        if (!isMixRendered(plan)) {
            await renderMixPreview(plan, deps.renderExport, signal);
        }

        return { clipId, path: plan.movie };
    });

    return {
        "audience.get": ({ clipId }) => answered(async () => shownAudience(await openClip(clipOf(clipId).movie))),
        "audience.turn": ({ ids, at, hidden, ...shape }) =>
            make(shape, (state) => {
                const words = named({ ids, at });

                if (!words) {
                    return planGiveBack(state);
                }

                const plan = planTurn(state, words, hidden);
                noteTurned(state, plan.words, hidden);
                return plan;
            }),
        "audience.how": ({ ids, at, set, values, ...shape }) =>
            make(shape, (state) => {
                const mix = set ? setNamed(set) : null;
                const wanted = { ...(mix ? valuesOfSet(mix) : {}), ...kept(values ?? {}) };
                return planHow(state, named({ ids, at }), wanted, mix?.title);
            }),
        "audience.sets": ({ clipId }) =>
            answered(async () => {
                const facts = clipId ? readFacts(clipOf(clipId).movie) : undefined;
                const hasNoFace = facts !== undefined && factsOf(facts, "head").length === 0;
                return {
                    sets: listSets(),
                    ways: {
                        params: bleep.params.filter(({ id }) => !ONE_WORD.has(id)),
                        sounds: SOUND_WAYS.map(shownWay),
                        letters: LETTER_WAYS.map((way) => ({ ...shownWay(way), example: way.example })),
                        pictures: PICTURE_WAYS.map((way) => ({
                            ...shownWay(way),
                            blocked: hasNoFace && way.id !== "none" ? "No face was found in this clip." : null,
                        })),
                    },
                };
            }),
        "audience.preview": ({ clipId, ...wish }, { by }) =>
            answered(async () => {
                const clip = clipOf(clipId);
                const plan = await planMixPreview(clip, wish);
                const facts = { durationSec: MIX_PREVIEW_SEC, middle: plan.middle };

                if (isMixRendered(plan)) {
                    return { movie: plan.movie, poster: mixPosterOf(plan), ...facts, job: null };
                }

                deps.requireExporter();
                const title = wish.set ? setNamed(wish.set).title : "A hidden word";
                return {
                    ...{ movie: null, poster: null, ...facts },
                    job: jobs.add({
                        kind: "audience.preview",
                        label: `${title} on ${nameOf(clip)}`,
                        target: { clipId, url: wish.set ?? "try" },
                        first: true,
                        params: { clipId, ...wish },
                        by: by(),
                    }),
                };
            }),
        "audience.video": ({ id }) => answered(() => videoAudience(id)),
        "audience.account": (asked) =>
            answered(async () => {
                const file = changeChannels((now) => setAccountAudience(now, asked));
                changed({ what: "channels", id: asked.channelId });
                return { channel: findChannel(file, asked.channelId) };
            }),
        "audience.save": ({ title, values }) =>
            answered(async () => {
                const set = saveSet(title, kept(values));
                changed({ what: "effects", id: "bleep" });
                return { set };
            }),
        "audience.forget": ({ set }) =>
            answered(async () => {
                const removed = forgetSet(set);
                changed({ what: "effects", id: "bleep" });
                return { removed };
            }),
        "audience.learn": ({ text, rude, scope, ...shape }) =>
            answered(async () => {
                const clip = clipOf(shape.clipId);
                const { streamer } = clip;

                if (scope === "streamer" && !streamer) {
                    throw new RpcError(CLIPS_ERRORS.refused, "This clip has no streamer, so remember it for all");
                }

                const wordsOf = (state: ClipState) =>
                    rudeWordsOf(state).flatMap((word) => (bare(word.text) === bare(text) ? [word.fromSec] : []));
                const before = wordsOf(await openClip(clip.movie));
                judgeWord(text, rude, scope === "streamer" && streamer ? { scope, streamer } : { scope: "all" });

                if (streamer) {
                    noteAsked(streamer, text);
                }

                changed({ what: "effects", id: "bleep" });
                const say = rude === null ? "What a word is" : rude ? `Always hide “${text}”` : `“${text}” is not rude`;
                return make(shape, (state) => planDueAt(state, [...before, ...wordsOf(state)], say));
            }),
    };
}
