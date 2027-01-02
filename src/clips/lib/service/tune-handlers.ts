import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { sourceTimeOf } from "@genesiscz/utils/recording-editor/project";
import type { TextLook } from "@genesiscz/utils/recording-editor/text-look";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { inEveryShape } from "../audience/in-shapes";
import { planCaptions } from "../caption-choice";
import { CLIP_FORMAT } from "../clip-format";
import { type ClipState, type Plan, redoStep } from "../clip-state";
import { bareEdit, editWith, type RenderStill, renderStillOf } from "../clip-still";
import { stepFace } from "../compilation/face-steps";
import { faceSecOf } from "../cover";
import { EFFECTS } from "../director";
import { type EffectReport, explain } from "../explain";
import { handlesOf } from "../handles";
import { planHook } from "../hook-plan";
import { itemsOf, setOps, type Values } from "../items";
import { CAPTION_EFFECTS, type ClipLook, LAYOUT_LOOKS } from "../look";
import { MODES } from "../modes";
import { NotScanned } from "../not-scanned";
import { checkValues, type EffectParam, type ParamValues } from "../params";
import type { Proposal } from "../proposals";
import type { LayoutId } from "../scenes/layouts";
import { type ShownScene, shownScenes } from "../scenes/shown";
import { NewerPicture } from "../still-line";
import { chosenOnly, lookFor, saveChosen, saveLook, type TasteScope } from "../taste";
import {
    ChangedInEditor,
    effectOf,
    noGameOf,
    noHeadAt,
    planLook,
    planSeen,
    planTune,
    planWhen,
    tryWhen,
    whyNoFace,
} from "../tune";
import { CLIPS_ERRORS } from "./protocol";
import { type DoorParts, type Shape, shapeDoors, withoutCuts } from "./shape-doors";
import type { ShownLook, ShownProposal } from "./tune-protocol";

const byMain = (a: EffectParam, b: EffectParam) => Number(b.main ?? false) - Number(a.main ?? false);

/** When an operation shows something. A cut and a sound show nothing. */
function shows(op: Proposal["ops"][number]): { fromSec: number; toSec: number } | null {
    switch (op.op) {
        case "text":
        case "zoom":
        case "shape":
        case "redact":
            return { fromSec: Number(op.from), toSec: Number(op.to) };
        case "layerAdd":
            return op.startUs === undefined || op.endUs === undefined
                ? null
                : { fromSec: op.startUs / 1e6, toSec: op.endUs / 1e6 };
        default:
            return null;
    }
}

/** Other values for one element, for a picture: they belong to no effect. */
function planItem(state: ClipState, { id, values }: { id: string; values: Values }): Plan {
    const { edit, file, input } = state;
    const item = itemsOf(edit, { file, canvas: input.context.canvas }).find((other) => other.id === id);

    if (!item) {
        throw new Error(`No element ${id} in this clip; item.list names them`);
    }

    return { remove: [], add: [], file, say: "", before: setOps(item, values, edit) };
}

/** Half of the way through the first thing that it shows, and one second into one that stands for long. */
function seenAt({ atSec, toSec, ops }: Proposal): number {
    const seen = ops.flatMap((op) => shows(op) ?? []).sort((a, b) => a.fromSec - b.fromSec)[0];
    const { fromSec, toSec: end } = seen ?? { fromSec: atSec, toSec };
    const length = end - fromSec;
    return Math.round((fromSec + (length > 8 ? 1 : length / 2)) * 1000) / 1000;
}

/** A whole look has a page of its own (captions.styles gives it), and in the list of the controls it is no control. */
const isShown = (param: EffectParam) => param.kind !== "look";
const withoutLook = ({ look: _look, ...values }: ParamValues): ParamValues => values;

export function shownProposals(proposals: readonly Proposal[], source: ClipState["input"]["context"]): ShownProposal[] {
    return proposals.map((proposal) => {
        const effect = EFFECTS.find((item) => item.id === proposal.effect);
        // Taken apart it is no effect any more: there is nothing to turn and nothing to take on the picture.
        const params = proposal.apart ? [] : [...(effect?.params ?? [])].filter(isShown).sort(byMain);
        const timed = params.some((param) => param.kind === "span");
        return {
            ...proposal,
            ...(proposal.values ? { values: withoutLook(proposal.values) } : {}),
            ...(proposal.tuned ? { tuned: withoutLook(proposal.tuned) } : {}),
            params,
            changed: Boolean(proposal.tuned ?? proposal.byHand),
            may: { move: timed, stretch: timed },
            handles: proposal.apart ? [] : handlesOf(proposal, params, source),
            seenAtSec: seenAt(proposal),
            nothingToChange: proposal.apart
                ? "Taken apart. Its elements are yours; change them one by one."
                : (effect?.nothingToChange ?? null),
            suggestion: Boolean(effect?.onlyOffered) && !proposal.always && !proposal.tuned && !proposal.byHand,
        };
    });
}

const LAYOUT_TITLES = {
    steady: "Face on top",
    moving: "They take turns",
    face: "Only the face",
    whole: "Whole picture",
} as const;
const AMOUNT_TITLES = { none: "None", few: "Few", many: "Many" } as const;
const MODE_TITLES = { careful: "Careful", normal: "Normal", wild: "Wild" } as const;

/** The layouts of a scene that are one of the choices for the whole clip. */
const LOOK_OF: Partial<Record<LayoutId, ClipLook["layout"]>> = {
    split: "steady",
    "camera-below": "steady",
    "camera-full": "face",
    whole: "whole",
};

/**
 * The choice that the clip shows. It is read from the scenes, as the picture is, so that the chosen one and the picture
 * never say two things: a layout of one scene, or a face that was pulled over the whole height, goes before the switch.
 */
function layoutShown(look: ClipLook, scenes: readonly ShownScene[]): ClipLook["layout"] | null {
    const looks = new Set(scenes.map(({ layout }) => LOOK_OF[layout] ?? null));
    const [only] = looks;

    if (looks.size !== 1) {
        // Scenes differ by themselves, too: his camera fills the picture for a while.
        return scenes.some(({ chosen }) => chosen) ? null : look.layout;
    }

    return only === "steady" && look.layout === "moving" ? "moving" : only;
}

/** The picture of a camera that nobody found cannot be shown. */
const hasNoCamera = (scenes: readonly ShownScene[]) => scenes.every(({ boxes }) => !boxes.camera);

/**
 * The switch says what stands in the picture, as the layout does. Words that a model on this Mac heard wait as an idea until
 * a person takes them, and a clip that wants captions and has none would show a switch that is on and nothing under it.
 */
const hasCaptions = ({ file, edit }: ClipState) =>
    file.proposals.some((item) => item.state === "accepted" && CAPTION_EFFECTS.has(item.effect)) ||
    (edit.texts ?? []).some((note) => (note.words?.length ?? 0) > 0);

export function shownLook(look: ClipLook, state: ClipState | null): ShownLook {
    const facts = state?.input.facts.facts ?? [];
    const has = (...kinds: string[]) => !state || facts.some((fact) => kinds.includes(fact.kind));
    const noFace = has("head", "webcam-box") ? null : "No face was found in this clip.";
    const noWebcam = has("webcam-box") ? null : "No webcam window was found in this clip.";
    const noChat = has("chat-spike", "chat-line") ? null : "No chat was saved for this clip.";
    const noWords = has("word") ? null : "This clip has no words.";
    const scenes = state ? shownScenes(state) : [];
    const tried = (layout: ClipLook["layout"]) =>
        state && !noFace && hasNoCamera(scenes) ? whyNoFace(state, layout) : null;
    const layoutBlocked = {
        steady: (state && noGameOf(state)) ?? tried("steady"),
        moving: noWebcam,
        face: noFace ?? tried("face"),
        whole: null,
    };
    const amounts = (value: ClipLook["zooms"], blocked: string | null) => ({
        value,
        options: (["none", "few", "many"] as const).map((id) => ({
            id,
            title: AMOUNT_TITLES[id],
            blocked: id === "none" ? null : blocked,
        })),
    });
    return {
        layout: {
            value: scenes.length > 0 ? layoutShown(look, scenes) : look.layout,
            options: LAYOUT_LOOKS.map((id) => ({ id, title: LAYOUT_TITLES[id], blocked: layoutBlocked[id] })),
        },
        zooms: amounts(look.zooms, noFace),
        chat: amounts(look.chat, noChat),
        captions: {
            value: look.captions && (state === null || hasCaptions(state)),
            options: [
                { id: true, title: "On", blocked: noWords },
                { id: false, title: "Off", blocked: null },
            ],
        },
        mode: { value: look.mode, options: MODES.map((id) => ({ id, title: MODE_TITLES[id], blocked: null })) },
    };
}

/** What a person reads when a change cannot be made. */
export async function answered<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof RpcError || error instanceof NotScanned) {
            throw error;
        }

        const message = error instanceof Error ? error.message : String(error);
        throw new RpcError(
            error instanceof ChangedInEditor ? CLIPS_ERRORS.changedInEditor : CLIPS_ERRORS.refused,
            message
        );
    }
}

function scopeOf({ scope, streamer }: { scope: "all" | "streamer"; streamer?: string }): TasteScope {
    if (scope === "all") {
        return { scope };
    }

    if (!streamer) {
        throw new RpcError(CLIPS_ERRORS.refused, "Name the streamer");
    }

    return { scope, streamer };
}

/** As high as the upright one, so a wide stage is as sharp. */
const STILL = { width: 540, height: 960 };

function stillWidth(format?: string): number {
    const { full } = formatNamed(format ?? CLIP_FORMAT);
    return Math.min(1080, Math.max(STILL.width, Math.round((STILL.height * full.width) / full.height / 2) * 2));
}

/** The newest question for the large picture of each clip. An answer to an older one shows what nobody wants to see. */
const newestStill = new Map<string, number>();

function stageStill(clipId: string): () => boolean {
    const turn = (newestStill.get(clipId) ?? 0) + 1;
    newestStill.set(clipId, turn);
    return () => newestStill.get(clipId) !== turn;
}

export function tuneHandlers({ clipOf, detail, changed, renderStill }: DoorParts & { renderStill: RenderStill }) {
    const doors = shapeDoors({ clipOf, detail, changed });
    /** `ids`: the effects that it is about. */
    const make = ({ clipId, format }: Shape, plan: (state: ClipState) => Plan, ids?: readonly string[]) =>
        answered(() => doors.plan({ clipId, format }, plan, ids));
    /** Every proposal of an effect in a clip, or in one of its shapes. */
    const idsOf = async (shape: Shape, effect: string) =>
        shape.format
            ? (await doors.state(shape)).file.proposals.filter((item) => item.effect === effect).map(({ id }) => id)
            : [];

    return {
        "proposal.tune": (params: Shape & { id: string; values: ParamValues; replace?: true }) =>
            make(params, (state) => planTune(state, params.id, params.values, { replace: params.replace }), [
                params.id,
            ]),
        "proposal.reset": (params: Shape & { id: string }) =>
            make(params, (state) => planTune(state, params.id, {}, { replace: true, reset: true }), [params.id]),
        "proposal.still": (
            params: Shape & {
                id?: string;
                effect?: string;
                values?: ParamValues;
                look?: Partial<ClipLook>;
                hook?: string;
                item?: { id: string; values: Values };
                captions?: TextLook;
                bare?: true;
                atSec?: number;
                playsAtSec?: number;
                width?: number;
            },
            { signal }: { signal: AbortSignal }
        ) =>
            answered(async () => {
                const clip = clipOf(params.clipId);
                // Only the stage asks without a width.
                const isOld = params.width === undefined ? stageStill(clip.id) : undefined;
                const { format } = params;
                const state = await doors.state(params);
                const { effect } = params;
                const played =
                    params.playsAtSec === undefined
                        ? undefined
                        : sourceTimeOf(state.edit, params.playsAtSec * 1e6) / 1e6;
                const wanted =
                    params.atSec ?? played ?? faceSecOf(clip.movie, state.input.facts) ?? clip.durationSec / 3;
                const seen = effect ? planSeen(state, { effect, atSec: wanted, values: params.values }) : null;
                const atSec = seen ? seenAt(seen.proposal) : wanted;
                const plan = seen
                    ? seen.plan
                    : params.look
                      ? planLook(state, params.look, { replace: true })
                      : params.hook !== undefined
                        ? planHook(state, params.hook)
                        : params.item
                          ? planItem(state, params.item)
                          : params.captions
                            ? planCaptions(state, { look: params.captions }, { replace: true })
                            : params.id
                              ? planTune(state, params.id, params.values ?? {}, {
                                    replace: params.values !== undefined,
                                })
                              : null;

                if (isOld?.()) {
                    throw new NewerPicture();
                }

                const project = params.bare ? await bareEdit(state) : await editWith(state, plan);
                const picture = await renderStillOf({
                    ...{ clip, project, atSec },
                    width: params.width ?? stillWidth(format),
                    slot: [
                        ...(format ? [format] : []),
                        params.bare
                            ? "bare"
                            : effect
                              ? `effect-${effect}`
                              : params.look
                                ? `look-${params.look.layout ?? "other"}`
                                : "still",
                    ].join("-"),
                    keep: params.bare || effect !== undefined,
                    ...{ render: renderStill, signal, isOld, isSmall: isOld === undefined },
                });
                const list = (plan?.file ?? state.file).proposals.filter((item) => item.state === "accepted");
                return {
                    ...picture,
                    note: params.look?.layout === "face" ? noHeadAt(state, atSec) : null,
                    marks: shownProposals(list, state.input.context).flatMap(({ id, handles }) =>
                        handles
                            .filter(({ fromSec, toSec }) => atSec >= fromSec && atSec < toSec)
                            .map((handle) => ({ id, ...handle }))
                    ),
                };
            }),
        "effect.defaults": ({
            effect: name,
            values,
            ...where
        }: {
            effect: string;
            scope: "all" | "streamer";
            streamer?: string;
            values?: ParamValues | null;
        }) =>
            answered(async () => {
                const effect = effectOf(name);
                const params = [...effect.params, ...effect.numbers];
                const target = scopeOf(where);

                const single = effect.onlyHere?.find((id) => values?.[id] != null);

                if (single) {
                    const label = effect.params.find((param) => param.id === single)?.label ?? single;
                    throw new Error(
                        `"${label}" is chosen on one clip at a time, because it takes a part of the video away. Change it on the clip.`
                    );
                }

                if (values !== undefined) {
                    saveChosen(effect.id, target, values && checkValues(params, values));
                    changed({ what: "effects", id: effect.id });
                }

                return {
                    effect: effect.id,
                    params,
                    all: chosenOnly(effect.id, { scope: "all" }),
                    streamer: where.streamer
                        ? chosenOnly(effect.id, { scope: "streamer", streamer: where.streamer })
                        : {},
                };
            }),
        "effect.when": (params: Shape & { effect: string; values: ParamValues }) =>
            answered(async () =>
                doors.plan(
                    params,
                    (state) => planWhen(state, params.effect, params.values),
                    await idsOf(params, params.effect)
                )
            ),
        "effect.when.try": (params: Shape & { effect: string; values: ParamValues }) =>
            answered(async () => tryWhen(await doors.state(params), params.effect, params.values)),
        "effect.add": ({
            effect,
            atSec,
            values,
            ...shape
        }: Shape & { effect: string; atSec: number; values?: ParamValues }) =>
            answered(() => doors.add(shape, effect, atSec, values)),
        "clip.hook.set": (params: Shape & { text: string }) => make(params, (state) => planHook(state, params.text)),
        "clip.look": (params: Shape & { look: Partial<ClipLook>; replace?: true }) => {
            const { look, replace, ...shape } = params;
            const { audience, ...ofShape } = look;
            const { captions, ...others } = ofShape;

            if (!shape.format) {
                return make(shape, (state) => planLook(state, look, { replace }));
            }

            // Who may watch it says what is heard, and that is one thing in every shape.
            if (audience) {
                return answered(async () => {
                    const { warnings } = await inEveryShape(
                        { clip: clipOf(shape.clipId), format: shape.format },
                        (state) => planLook(state, { audience }, { replace })
                    );
                    return Object.keys(ofShape).length === 0
                        ? doors.answer(shape, warnings)
                        : make(shape, (state) => withoutCuts(state, planLook(state, ofShape, { replace })));
                });
            }

            // In another shape the captions are the ones of the clip or of the video, so the switch only hides them there.
            return captions !== undefined && Object.keys(others).length === 0
                ? answered(() => doors.captionsBack(shape, captions))
                : make(shape, (state) => withoutCuts(state, planLook(state, look, { replace })));
        },
        "look.defaults": ({
            look,
            ...where
        }: {
            scope: "all" | "streamer";
            streamer?: string;
            look?: Partial<ClipLook>;
        }) =>
            answered(async () => {
                const target = scopeOf(where);

                if (look) {
                    saveLook(target, look);
                    changed({ what: "effects", id: null });
                }

                return { look: lookFor(target.scope === "streamer" ? target.streamer : null) };
            }),
        "clip.explain": (params: Shape & { effect?: string; switchedOn?: true }) =>
            answered(async () => {
                const { input } = await doors.state(params);
                const rows = explain(input, params.effect && effectOf(params.effect).id);
                const isOn = ({ came, effect }: EffectReport) => came || !input.off?.has(effect);
                return { effects: params.switchedOn ? rows.filter(isOn) : rows };
            }),
        "clip.redo": ({ clipId, format }: { clipId: string; format?: string }) =>
            answered(async () => {
                const clip = clipOf(clipId);
                const warnings = format ? await stepFace(clip, formatNamed(format), 1) : [];

                if (!format) {
                    await redoStep(clip.movie);
                }

                return doors.answer({ clipId, format }, warnings);
            }),
    };
}
