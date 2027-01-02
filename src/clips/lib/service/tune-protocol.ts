import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { z } from "zod";
import { handleSchema } from "../handles";
import { AMOUNTS, clipLookSchema, LAYOUT_LOOKS } from "../look";
import { MODES } from "../modes";
import { effectParamSchema, paramValuesSchema } from "../params";
import { proposalSchema } from "../proposals";
import { shape } from "./shape";

/** What a person changes about a clip: the controls of its effects, its big switches, and when an effect comes. */

const id = z.string().min(1);

/** A proposal as the window shows it: with its controls, and with the places on the picture that a hand can take. */
export const shownProposalSchema = proposalSchema.extend({
    /** The controls, the main ones first. `values` holds what each is set to. */
    params: z.array(effectParamSchema),
    /** A person changed it here. `tuned` says what. */
    changed: z.boolean(),
    /** What the timeline allows: to drag the block, and to drag its ends. */
    may: z.object({ move: z.boolean(), stretch: z.boolean() }),
    handles: z.array(handleSchema),
    /** The second of the clip's movie at which it is seen best: a text fades in, and a zoom needs its way. */
    seenAtSec: z.number(),
    /** One sentence for the rare effect that has no control. */
    nothingToChange: z.string().nullable(),
    /** Only a suggestion: nothing takes it on its own, so a page lists it apart from the director's ideas. */
    suggestion: z.boolean().default(false),
});
export type ShownProposal = z.infer<typeof shownProposalSchema>;

const switchOf = <T extends z.ZodType>(value: T) =>
    z.object({
        value,
        /** `blocked`: why this clip cannot have it. */
        options: z.array(z.object({ id: value, title: z.string(), blocked: z.string().nullable() })),
    });
const layoutLook = z.enum(LAYOUT_LOOKS);

/** The switch for who may watch it is in `audience` of the clip, because each of its steps says what it would do. */
export const shownLookSchema = z.object({
    /** Null: a person chose a layout for the scenes that is none of these. */
    layout: switchOf(layoutLook).extend({ value: layoutLook.nullable() }),
    zooms: switchOf(z.enum(AMOUNTS)),
    chat: switchOf(z.enum(AMOUNTS)),
    captions: switchOf(z.boolean()),
    mode: switchOf(z.enum(MODES)),
});
export type ShownLook = z.infer<typeof shownLookSchema>;

const whenSchema = z.object({
    /** The condition in words, with its numbers in it. */
    say: z.string(),
    /** Its numbers as controls. */
    params: z.array(effectParamSchema),
    values: paramValuesSchema,
});
const momentSchema = z.object({
    fromSec: z.number(),
    toSec: z.number(),
    peakSec: z.number(),
    /** 0..1 */
    score: z.number(),
    say: z.string(),
    came: z.boolean(),
    /** Why it did not come at this one. */
    why: z.string().nullable(),
});
export const effectReportSchema = z.object({
    effect: z.string(),
    title: z.string(),
    came: z.boolean(),
    /** One sentence: why it came, or why not. */
    why: z.string(),
    /** Null for an effect whose rule is not written as a condition yet. */
    when: whenSchema.nullable(),
    moments: z.array(momentSchema),
    /** Null: `effect.add` can put it into the clip. Else why not. */
    notByHand: z.string().nullable(),
});

/** Each change answers the whole clip, because one change can move other effects. */
export const tuneMethods = <S extends z.ZodRawShape, J extends z.ZodType>(detail: z.ZodObject<S>, job: J) => {
    const changed = detail.extend({
        warnings: z.array(z.string()),
        /** The scan that has to come first. The change goes in after it. */
        job: job.optional(),
    });
    const look = clipLookSchema.partial();
    return [
        defineMethod({
            name: "proposal.tune",
            params: z
                .object({
                    clipId: id,
                    format: shape,
                    id,
                    values: paramValuesSchema,
                    replace: z.literal(true).optional(),
                })
                .strict(),
            result: changed,
            doc: "Sets controls of one proposal; null takes one back. The proposal is in the edit afterwards, also when it was only proposed, as one change that one undo takes back. One that was changed in the editor is refused (changedInEditor) without replace.",
            effect: "reversible",
        }),
        defineMethod({
            name: "proposal.reset",
            params: z.object({ clipId: id, format: shape, id }).strict(),
            result: changed,
            doc: "Takes back everything that a person changed on one proposal, also what he changed in the editor.",
            effect: "reversible",
        }),
        defineMethod({
            name: "proposal.still",
            params: z
                .object({
                    clipId: id,
                    format: shape,
                    /** One proposal of the clip. Without it the clip as it stands. */
                    id: id.optional(),
                    /** An effect that the clip does not have, put there for this picture only. */
                    effect: id.optional(),
                    values: paramValuesSchema.optional(),
                    look: look.optional(),
                    /** Other words over its first seconds, as clip.hook.set would write them. */
                    hook: z.string().max(200).optional(),
                    /** One element with values that item.set would write. */
                    item: z
                        .object({ id, values: z.record(z.string(), z.unknown()) })
                        .strict()
                        .optional(),
                    /** The captions in this look, as captions.set would write them. */
                    captions: textLookSchema.optional(),
                    /** Only its layout: no caption, no hook and no effect. */
                    bare: z.literal(true).optional(),
                    /** In seconds of the clip's movie. Without it a bare picture shows him where his face is seen well. */
                    atSec: z.number().nonnegative().optional(),
                    /** The same as a second of what the clip plays, without what is cut out. */
                    playsAtSec: z.number().nonnegative().optional(),
                    width: z.number().int().min(90).max(1080).optional(),
                })
                .strict()
                .refine(({ id: own, effect, look: wanted }) => !effect || (!own && !wanted), {
                    error: "Ask for one new effect at a time",
                })
                .refine(({ bare, id: own, effect, look: wanted }) => !bare || (!own && !effect && !wanted), {
                    error: "A bare picture has nothing on it",
                })
                .refine(({ bare, atSec, playsAtSec }) => bare || atSec !== undefined || playsAtSec !== undefined, {
                    error: "Name the second",
                }),
            result: z.object({
                path: z.string(),
                width: z.number(),
                height: z.number(),
                /** The second that it shows. For a new effect it is the one at which that is seen best. */
                atSec: z.number(),
                /** What this picture cannot show at that second, in words for a person. */
                note: z.string().nullable(),
                /** What a hand can take at that second, 0..1 of the picture. */
                marks: z.array(handleSchema.extend({ id: z.string() })),
            }),
            doc: "One picture of the finished clip, with values, switches or a new effect that nobody has saved. Nothing changes. An effect that cannot stand at that second is refused with the reason. The file of the last picture stays, so the old one can show until the new one is there.",
            effect: "read",
        }),
        defineMethod({
            name: "effect.defaults",
            params: z
                .object({
                    effect: id,
                    scope: z.enum(["all", "streamer"]),
                    streamer: id.optional(),
                    /** Left out: only read. Null: forget them all. */
                    values: paramValuesSchema.nullable().optional(),
                })
                .strict(),
            result: z.object({
                effect: z.string(),
                /** The controls and the numbers of the condition. */
                params: z.array(effectParamSchema),
                /** What is chosen for every clip, and for the clips of the streamer. */
                all: paramValuesSchema,
                streamer: paramValuesSchema,
            }),
            doc: "What an effect starts with in every clip, or in every clip of one streamer. It holds for what is proposed from now on; what stands in a clip stays.",
            effect: "reversible",
        }),
        defineMethod({
            name: "effect.when",
            params: z.object({ clipId: id, format: shape, effect: id, values: paramValuesSchema }).strict(),
            result: changed,
            doc: "Moves the numbers that decide when an effect comes in this clip, as one change of the edit: it stands at exactly the moments where its condition holds now. What a person made his own stays.",
            effect: "reversible",
        }),
        defineMethod({
            name: "effect.when.try",
            params: z.object({ clipId: id, format: shape, effect: id, values: paramValuesSchema }).strict(),
            result: z.object({ when: whenSchema, moments: z.array(momentSchema) }),
            doc: "Where an effect would come with these numbers. Nothing changes and nothing is drawn, so it is quick enough for a slider.",
            effect: "read",
        }),
        defineMethod({
            name: "effect.add",
            params: z
                .object({
                    clipId: id,
                    format: shape,
                    effect: id,
                    atSec: z.number().nonnegative(),
                    values: paramValuesSchema.optional(),
                })
                .strict(),
            result: changed.extend({ id: z.string() }),
            doc: "Puts an effect at a second of the clip by hand, whatever its condition says. `id` is the new proposal.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.hook.set",
            params: z.object({ clipId: id, format: shape, text: z.string().max(200) }).strict(),
            result: changed,
            doc: "Writes these words over the first seconds of the clip, instead of the ones that stand there. A text from the editor keeps its place and its look. Empty words take the hook out.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.look",
            params: z.object({ clipId: id, format: shape, look, replace: z.literal(true).optional() }).strict(),
            result: changed,
            doc: "The big switches: layout, zooms, chat, captions, the automatic mode, and who may watch it (audience: raw, grown-ups, every-app or with-children; audience.get says what each would hide). One change of the edit. A zoom or a message that a person changed himself stays, and a warning says so. A layout or captions that he changed in the editor are only written over with `replace`.",
            effect: "reversible",
        }),
        defineMethod({
            name: "look.defaults",
            params: z
                .object({ scope: z.enum(["all", "streamer"]), streamer: id.optional(), look: look.optional() })
                .strict(),
            result: z.object({ look: clipLookSchema }),
            doc: "How every clip, or every clip of one streamer, starts. Without `look` it only reads.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.explain",
            params: z
                .object({
                    clipId: id,
                    format: shape,
                    effect: id.optional(),
                    /** Only the effects that may come by themselves, and the ones that are in the clip. */
                    switchedOn: z.literal(true).optional(),
                })
                .strict(),
            result: z.object({ effects: z.array(effectReportSchema) }),
            doc: "For each effect: what it waits for, where that happens in this clip, and why it came or did not come.",
            effect: "read",
        }),
        defineMethod({
            name: "clip.redo",
            params: z.object({ clipId: id, format: shape }).strict(),
            result: changed,
            doc: "Makes the change again that the last clip.undo took back.",
            effect: "reversible",
        }),
    ] as const;
};
