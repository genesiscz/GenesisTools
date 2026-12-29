import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { burnedCaptions } from "./burned-captions";
import { withSafeChat } from "./chat-messages";
import { type ClipEffect, type Refused, SAME_SEC } from "./clip-effect";
import { CLIP_FORMAT, worksIn } from "./clip-format";
import { type ClipShape, shapeOf } from "./clip-shape";
import type { Scene } from "./conditions";
import { isLayout } from "./director-rules";
import { EFFECTS } from "./effects";
import { breathingLayout, breathingWishes } from "./effects/breathing-layout";
import { faceOverGame, stackWishes } from "./effects/face-over-game";
import { headCenter, headWishes } from "./effects/head-center";
import { ownCaptions } from "./effects/own-captions";
import { safeZones } from "./effects/safe-zones";
import { squareLayout, squareWishes } from "./effects/square-layout";
import { wideLayout, wideWishes } from "./effects/wide-layout";
import type { FactsFile } from "./facts";
import { habit } from "./habit";
import { type LayoutSpan, planLayout } from "./layout";
import { allows, type ClipLook, OWNERS_LOOK } from "./look";
import { type ParamValues, resolveValues, valueReader } from "./params";
import { takenBy } from "./place-text";
import { type ClipContext, type Proposal, proposalSchema, type TunedEntry } from "./proposals";
import { OPEN_ZONE, SAFE_ZONE } from "./safe-zone";
import { asAccepted } from "./scenes/accepted";
import { knownFor, standsFree } from "./scenes/for-format";
import { type ClipScenes, type SceneSpan, sceneSpans } from "./scenes/spans";
import { planSquare, SQUARE } from "./scenes/square-plan";
import { planWide } from "./scenes/wide-plan";

export interface ProposeInput {
    facts: FactsFile;
    context: Omit<ClipContext, "layout" | "values" | "look">;
    /** Effects that are switched off; without the settings of a person, those that are off at first. */
    off?: ReadonlySet<string>;
    /** Effects that a person wants in every clip, at the best place that there is. */
    always?: ReadonlySet<string>;
    /** The proposals of an earlier run. What a person decided stays decided. */
    previous?: readonly Proposal[];
    look?: ClipLook;
    /** A person chose the layout of this clip, and it is not only what every clip starts with. */
    isLayoutAsked?: boolean;
    /** What a person chose about the scenes of the clip. */
    scenes?: ClipScenes;
    /** What is chosen for every proposal of an effect, the general choice first (taste.ts). */
    chosen?: (effect: string) => readonly ParamValues[];
    /** What a person changed on single proposals, and what he put into the clip by hand. */
    tuned?: readonly TunedEntry[];
    /** Effects that a person has just asked for with a switch: they go before what nobody asked for. */
    prefer?: (effect: string) => boolean;
    /** Accepted or dropped proposals (their ids) that are worked out anew, because something under them changed. */
    refresh?: ReadonlySet<string>;
}

/** Read at the call: the effects import this file, so their list is not there yet when it loads. */
const offAtFirst = (): ReadonlySet<string> =>
    new Set(EFFECTS.filter((effect) => effect.offAtFirst).map((effect) => effect.id));
let sameSecs: ReadonlyMap<string, number> | undefined;
/** Scans of one moment differ by a frame or two; closer than this it is the same proposal. */
const sameSecOf = (effect: string): number => {
    sameSecs ??= new Map(EFFECTS.map(({ id, sameSec }) => [id, sameSec]));
    return sameSecs.get(effect) ?? SAME_SEC;
};

type OfMoment = Pick<Proposal, "effect" | "atSec" | "momentSec">;

export const momentOf = (proposal: OfMoment) => proposal.momentSec ?? proposal.atSec;

/** What a person decided or changed holds for the same moment of the same effect, also when a scan moves it a little. */
export const sameMoment = (a: OfMoment, b: OfMoment): boolean =>
    a.effect === b.effect && (isLayout(a.effect) || Math.abs(momentOf(a) - momentOf(b)) < sameSecOf(a.effect));

export const momentOfEntry = ({ effect, momentSec }: TunedEntry): OfMoment => ({ effect, momentSec, atSec: momentSec });

export const covers = (item: Proposal, atSec: number) => atSec >= item.atSec - SAME_SEC && atSec < item.toSec;

/** One clip as the effects see it: its facts, its layout, and what every control is set to. */
export interface Stage {
    prefer?: (effect: string) => boolean;
    facts: FactsFile;
    look: ClipLook;
    shape: ClipShape;
    /** Where the camera, the game and the overlays stand over the clip. */
    scenes: readonly SceneSpan[];
    layout: readonly LayoutSpan[];
    /** The effects that may come by themselves. */
    live: readonly ClipEffect[];
    /** Why an effect may not come by itself, or null. */
    silent(effect: ClipEffect): string | null;
    /** What an effect sees. `values` are those of one proposal. */
    scene(effect: string, values?: ParamValues): Scene;
    /** Everything that an effect finds, with each moment that a person changed worked out with his values. */
    found(effect: ClipEffect): Proposal[];
    /** One moment with the values of a person. */
    one(effect: ClipEffect, entry: TunedEntry): Proposal | Refused;
    /** The places that it can have in this clip, the best first, also when its condition holds nowhere. */
    placesFor(effect: ClipEffect): Proposal[];
}

export function setStage(input: ProposeInput): Stage {
    const { context, off = offAtFirst(), previous = [], look = OWNERS_LOOK, tuned = [], refresh } = input;
    const { format = CLIP_FORMAT } = context;
    const chosen = (effect: string): readonly ParamValues[] => {
        const own = EFFECTS.find((item) => item.id === effect)?.onlyHere ?? [];
        const values = input.chosen?.(effect) ?? [];
        return own.length === 0
            ? values
            : values.map((item) => Object.fromEntries(Object.entries(item).filter(([id]) => !own.includes(id))));
    };
    // No effect ever sees a message that may not stand in a picture.
    const facts = withSafeChat(input.facts, { clean: context.cleanChat });
    const silent = (effect: ClipEffect): string | null => {
        if (!worksIn(effect, format)) {
            return "it is made for another shape of the picture";
        }

        // The layout of a clip is one choice between four. The one that moves is there when it was chosen, and only then.
        if (effect === breathingLayout) {
            return look.layout === "moving" ? null : "the layout of this clip stands still";
        }

        if (off.has(effect.id)) {
            return "it is switched off";
        }

        if (!allows(look, effect.id)) {
            return "the switches of this clip leave no room for it";
        }

        // What he says for every clip counts more than what his drops taught.
        const isWanted = input.always?.has(effect.id) || habit(effect, context.streamer) > 0;
        return isWanted ? null : "it was dropped five times in a row for this streamer";
    };
    const live = EFFECTS.filter((effect) => silent(effect) === null);
    const decided = previous.filter((proposal) => proposal.state !== "proposed");
    const entriesOf = (effect: string) => tuned.filter((entry) => entry.effect === effect);
    /** Another effect asks how this one stands: the change of a person counts when the clip has it once. */
    const general = (effect: string): readonly ParamValues[] => {
        const own = entriesOf(effect);
        const once = own.length === 1 && previous.filter((item) => item.effect === effect).length <= 1;
        return once ? [...chosen(effect), own[0].values] : chosen(effect);
    };
    const accepted = (effect: ClipEffect) => (fromSec: number) =>
        decided.some((item) => item.effect === effect.id && item.state === "accepted" && covers(item, fromSec));
    const may = (effect: ClipEffect) => (fromSec: number) =>
        accepted(effect)(fromSec) ||
        (live.includes(effect) &&
            !decided.some((item) => item.effect === effect.id && item.state === "dropped" && covers(item, fromSec)));
    // Lines that a person calls no captions stand in nobody's way. The guards go on reading them.
    const { "are-captions": areCaptions } = valueReader(general)(ownCaptions.id, ownCaptions.params);
    const captions = areCaptions ? [] : burnedCaptions(facts);
    const withoutCaptions = { ...facts, facts: facts.facts.filter((fact) => !captions.some((line) => line === fact)) };
    const whole = look.layout === "whole";
    const spansWith = (best: ClipShape["best"]) =>
        sceneSpans({
            facts,
            ...input.scenes,
            known: knownFor(format, context.streamer?.scenes),
            frame: { source: context.source, canvas: context.canvas, best },
        });
    // Which of two people stands above follows from what the clip is about.
    const found = spansWith(null);
    const scenes = found.some(({ people }) => people)
        ? spansWith(
              shapeOf({
                  facts: withoutCaptions,
                  context: { ...context, layout: [], look, values: valueReader(general) },
              }).best
          )
        : found;
    const upright = () =>
        planLayout({
            scenes,
            facts,
            source: context.source,
            canvas: context.canvas,
            wishes: { ...stackWishes(valueReader(general), look), asked: input.isLayoutAsked },
            head: headWishes(valueReader(general)),
            breathing: breathingWishes(valueReader(general)),
            may: {
                stack: (fromSec) =>
                    accepted(breathingLayout)(fromSec) ||
                    accepted(faceOverGame)(fromSec) ||
                    (!whole && may(faceOverGame)(fromSec)),
                head: (fromSec) => accepted(headCenter)(fromSec) || (!whole && may(headCenter)(fromSec)),
                // A steady layout that a person took stays steady.
                breathe: (fromSec) =>
                    accepted(breathingLayout)(fromSec) ||
                    (may(breathingLayout)(fromSec) && !accepted(faceOverGame)(fromSec)),
            },
        });
    const wide = () =>
        planWide({
            facts,
            source: context.source,
            canvas: context.canvas,
            scenes: scenes.map((scene) => ({ ...scene, cutOut: standsFree(scene) })),
            kept: context.kept,
            look,
            likes: context.likes,
            wishes: wideWishes(valueReader(general)),
            may: may(wideLayout),
        });
    const square = () =>
        planSquare({
            facts,
            source: context.source,
            canvas: context.canvas,
            scenes,
            likes: context.likes,
            may: may(squareLayout),
            wishes: squareWishes(valueReader(general)),
        });
    const stream = (): LayoutSpan[] => [{ kind: "source", fromSec: 0, toSec: facts.durationSec }];
    /** A shape without a planner shows the whole picture of the stream. */
    const planners: Readonly<Record<string, () => LayoutSpan[]>> = {
        [CLIP_FORMAT]: upright,
        "16x9": wide,
        [SQUARE]: square,
    };
    const planned = (planners[format] ?? stream)();
    const layout = asAccepted({
        planned,
        format,
        accepted: decided.filter(
            (item) => item.state === "accepted" && isLayout(item.effect) && !refresh?.has(item.id)
        ),
        source: context.source,
        canvas: context.canvas,
    });
    const { zone } = valueReader(general)(safeZones.id, safeZones.params);
    // The usual zone is known by its identity: a small message of the chat may go a little lower than it.
    const isUsual = Object.entries(SAFE_ZONE).every(
        ([key, value]) => Math.abs(zone[key as keyof typeof zone] - value) < 0.001
    );
    // Only an upright picture stands under the buttons of an app. A player leaves the middle of the others free.
    const own = format === CLIP_FORMAT ? (isUsual ? SAFE_ZONE : zone) : formatNamed(format).safe;
    const safeZone = off.has(safeZones.id) ? OPEN_ZONE : own;
    const guards = new Set(EFFECTS.filter((effect) => effect.guard).map((effect) => effect.id));
    // What is worked out anew together has no place yet, so nobody keeps off where it was.
    const standing = decided
        .filter((item) => item.state === "accepted" && !refresh?.has(item.id))
        .flatMap(({ effect, ops }) => takenBy(ops, context.canvas).map((taken) => ({ ...taken, effect })))
        .concat((context.byHand ?? []).map((taken) => ({ ...taken, effect: "by hand" })));
    const scene = (effect: string, values?: ParamValues): Scene => ({
        facts: guards.has(effect) ? facts : withoutCaptions,
        context: {
            ...context,
            standing: standing.filter((text) => text.effect !== effect),
            layout,
            look,
            safeZone,
            values: valueReader((id) => (id === effect && values ? [...chosen(id), values] : general(id))),
        },
    });
    const dress = (effect: ClipEffect, proposal: Proposal, values?: ParamValues): Proposal => {
        const { params } = effect;
        const read = resolveValues(params, ...(values ? [...chosen(effect.id), values] : general(effect.id)));
        return {
            ...proposal,
            ...proposalSchema.parse(proposal),
            ...(params.length > 0 ? { values: { ...read, ...proposal.values } } : {}),
            ...(values && Object.keys(values).length > 0 ? { tuned: values } : {}),
        };
    };
    const plain = (effect: ClipEffect): Proposal[] => {
        const seen = scene(effect.id);
        return effect.propose(seen.facts, seen.context).map((proposal) => dress(effect, proposal));
    };
    const one = (effect: ClipEffect, { values, momentSec, added }: TunedEntry): Proposal | Refused => {
        const answer = effect.byHand(momentSec, scene(effect.id, values));
        return "refused" in answer ? answer : { ...dress(effect, answer, values), ...(added ? { byHand: true } : {}) };
    };

    const shape = shapeOf(scene(""));
    const at = (share: number) => shape.fromSec + (shape.toSec - shape.fromSec) * share;

    return {
        prefer: input.prefer,
        facts,
        look,
        shape,
        scenes,
        layout,
        live,
        silent,
        scene,
        one,
        placesFor(effect) {
            const places = [...(shape.best ? [shape.best.peakSec] : []), at(0.6), at(0.35), at(0.8)];
            return effect.placesIn(scene(effect.id), places).map((proposal) => dress(effect, proposal));
        },
        found(effect) {
            const own = entriesOf(effect.id).flatMap((entry) => {
                const answer = one(effect, entry);
                return "refused" in answer ? [] : [answer];
            });
            return [...plain(effect).filter((item) => !own.some((other) => sameMoment(item, other))), ...own];
        },
    };
}
