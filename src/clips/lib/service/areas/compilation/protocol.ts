import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { CAPTION_STATES } from "../../../compilation/captions";
import { CARDS } from "../../../compilation/cards";
import { planChangeSchema } from "../../../compilation/change";
import { CLIP_MUSIC_STATES } from "../../../compilation/clip-music";
import {
    compilationSchema,
    entrySchema,
    noteChoiceSchema,
    QUALITIES,
    transitionChoiceSchema,
    videoCaptionsSchema,
} from "../../../compilation/types";

/**
 * A full video from many clips. The board of the window is the plan; what is built from it is a clip like every other
 * one (`clipId`), so "Open in the editor", the check, the export and a post use the methods of a clip. Every change
 * answers what `compilation.get` answers.
 */

const id = z.string().min(1);
const sec = z.number().nonnegative();
const quality = z.enum(QUALITIES);
const size = z.object({ width: z.number().int().positive(), height: z.number().int().positive() });

/**
 * plan: nothing is built yet. stale: the plan asks for another movie than the one that is there. ready: the preview shows
 * the plan. working: a job builds it. failed: the last build of it ended with a fault.
 */
export const COMPILATION_STATES = ["empty", "plan", "stale", "ready", "working", "failed"] as const;
/** Of one clip in one quality. "have" costs nothing at the next build. */
export const PART_STATES = ["have", "to-make", "working", "failed"] as const;
/**
 * Which edit of the clip plays. own: the clip is made in this shape. derived: made from the clip's own edit at each build.
 * by-hand: somebody opened the clip in this shape and changed what stands on the canvas.
 */
export const FACES = ["own", "derived", "by-hand"] as const;

/**
 * What stands on the disk of a video. draft: something plays in the window and no file was finished. changed: a file was
 * finished and the video is another one since. finished: the file is the video as it is.
 */
export const MADE_KINDS = ["none", "draft", "changed", "finished"] as const;

export const madeSchema = z.object({
    kind: z.enum(MADE_KINDS),
    /** Clips that are not as they were in what was made last. */
    changed: z.number().int().nonnegative(),
});
export type Made = z.infer<typeof madeSchema>;

/** The entry in front of the person, so that its part is drawn first. */
const front = id.optional();

export const compilationRowSchema = z.object({
    id,
    title: z.string(),
    format: id,
    entries: z.number().int().nonnegative(),
    /** Of the finished video, with its cards. */
    durationSec: sec,
    state: z.enum(COMPILATION_STATES),
    /** What stands on the disk of it, the same as compilation.get says. */
    made: madeSchema,
    /** A picture of its first clip, or null. */
    poster: z.string().nullable(),
    /** The clip that its last build made, or null. */
    clipId: id.nullable(),
    updatedAt: z.string(),
});
export type CompilationRow = z.infer<typeof compilationRowSchema>;

/** One cell of the board. */
export const compilationEntrySchema = entrySchema.extend({
    clip: z.object({
        title: z.string(),
        streamer: z.string().nullable(),
        poster: z.string().nullable(),
        /** The length of the clip as its edit plays it, before the trim. */
        durationSec: sec,
        /** Why the clip cannot play any more, or null. */
        gone: z.string().nullable(),
    }),
    /** How long it plays here, and where it starts in the finished video. */
    playsSec: sec,
    startsSec: sec,
    /** The trim on the clock of `clip.durationSec`: what a person drags. Without a trim the whole clip. */
    played: z.object({ fromSec: sec, toSec: sec }),
    face: z.enum(FACES),
    part: z.object({ draft: z.enum(PART_STATES), full: z.enum(PART_STATES) }),
    /** What the plan shows. `note` and `transition` of the entry say whether it is a choice of its own (null: the default). */
    shows: z.object({
        note: noteChoiceSchema.extend({
            /** The words in the picture; empty when nothing of them is known, and then there is no note. */
            filled: z.array(z.string()),
            /** Changed in the editor. The plan leaves it until "Reset". */
            byHand: z.boolean(),
        }),
        /** Null for the first entry, which follows nothing. */
        transition: transitionChoiceSchema
            .extend({ ms: z.number().int().nonnegative(), byHand: z.boolean() })
            .nullable(),
        /** The style that the video wants, and what the clip does with it. */
        captions: videoCaptionsSchema.extend({ state: z.enum(CAPTION_STATES) }),
        /** What the music of the clip itself does here. */
        music: z.enum(CLIP_MUSIC_STATES),
    }),
    /** The chapter that starts here, or null when it belongs to the chapter before. */
    chapter: z.object({ atSec: sec, title: z.string() }).nullable(),
});
export type CompilationEntry = z.infer<typeof compilationEntrySchema>;

/** One thing of the whole that a person changed in the editor, so the plan does not touch it any more. */
export const byHandSchema = z.object({
    /** Goes into `compilation.reset` as it is. */
    item: id,
    /** The entry or the card ("card-intro", "card-end") that it belongs to, or null: the music, a look. */
    entry: id.nullable(),
    /** "The note of The bridge" */
    say: z.string(),
});
export type ByHand = z.infer<typeof byHandSchema>;

const chaptersSchema = z.object({
    chapters: z.array(z.object({ atSec: sec, title: z.string() })),
    /** The lines for the text of a post; empty without chapters. */
    text: z.string(),
    /** Why there are none, or null. */
    why: z.string().nullable(),
});

const toRenderSchema = z.object({
    /** How many parts, and how many seconds of video they are. */
    parts: z.number().int().nonnegative(),
    seconds: sec,
    /** "2 clips are to be rendered, 74 s of video." or "Nothing is to be rendered." */
    say: z.string(),
});

export const compilationDetailSchema = z.object({
    /** The plan as it is saved, without what was built. */
    compilation: compilationSchema.omit({ built: true, writing: true }),
    /** False while the title is still the one that every new video has. */
    named: z.boolean().default(true),
    state: z.enum(COMPILATION_STATES),
    made: madeSchema,
    clipId: id.nullable(),
    durationSec: sec,
    entries: z.array(compilationEntrySchema),
    /** What a build of each quality would render now. */
    toRender: z.object({ draft: toRenderSchema, full: toRenderSchema }),
    byHand: z.array(byHandSchema),
    chapters: chaptersSchema,
    undo: z.string().nullable(),
    redo: z.string().nullable(),
    /** The job that builds or exports it now, or null. */
    jobId: id.nullable(),
});
export type CompilationDetail = z.infer<typeof compilationDetailSchema>;

const buildAnswer = z.discriminatedUnion("status", [
    z.object({ status: z.literal("started"), jobId: id }),
    z.object({
        status: z.literal("confirm"),
        /** Work of a person that the new movie has no place for. */
        lost: z.array(z.string()),
        /** Work of a person that stays and may look different. */
        touched: z.array(z.string()),
        question: z.string(),
    }),
]);

const one = z.object({ id }).strict();
/** The person read what is lost. An agent must not send it. */
const confirmed = z.literal(true).optional();
/** The two lists of the question that he answered with `confirmed`. A yes without them is asked again. */
const seen = z
    .object({ lost: z.array(z.string()), touched: z.array(z.string()) })
    .strict()
    .optional();

export const compilationMethods = [
    defineMethod({
        name: "compilation.list",
        params: z.object({}).strict(),
        result: z.object({
            compilations: z.array(compilationRowSchema),
            /** The shapes of a new one, in the order that a person is offered them. */
            formats: z.array(z.object({ id, title: z.string(), full: size })),
            /** What a line of a note can name as "{<id>}". */
            fields: z.array(z.object({ id, title: z.string() })),
        }),
        doc: "Every video made of clips, the one that was changed last first, the shapes there are, and the fields for the words of a note.",
        effect: "read",
    }),
    defineMethod({
        name: "compilation.new",
        params: z.object({ title: z.string().min(1).optional(), format: id, clipIds: z.array(id).optional() }).strict(),
        result: compilationDetailSchema,
        doc: "Starts a video from clips in this order. The shape comes first, because every clip is made in it; it can be changed later. Nothing is rendered.",
        effect: "reversible",
    }),
    defineMethod({
        name: "compilation.get",
        params: one,
        result: compilationDetailSchema,
        doc: "The whole plan: its clips in their order with the words of each note, what a build would render, what somebody changed by hand, and the chapters.",
        effect: "read",
    }),
    defineMethod({
        name: "compilation.set",
        params: z.object({ id, change: planChangeSchema }).strict(),
        result: compilationDetailSchema,
        doc: "One change of the plan and one step of Undo. A note, a transition, a card or the music shows in the editor at once; another order, another clip or another trim needs a build. What somebody changed in the editor stays as he left it.",
        effect: "reversible",
    }),
    defineMethod({
        name: "compilation.reset",
        params: z.object({ id, items: z.array(id).min(1) }).strict(),
        result: compilationDetailSchema,
        doc: "Gives elements that were changed in the editor back to the plan, named by `byHand[].item`.",
        effect: "reversible",
    }),
    defineMethod({
        name: "compilation.undo",
        params: one,
        result: compilationDetailSchema,
        doc: "Takes the last change of the plan back.",
        effect: "reversible",
    }),
    defineMethod({
        name: "compilation.redo",
        params: one,
        result: compilationDetailSchema,
        doc: "Does the change again that was taken back.",
        effect: "reversible",
    }),
    defineMethod({
        name: "compilation.forget",
        params: one,
        result: z.object({ compilations: z.array(compilationRowSchema) }),
        doc: "Deletes the video, its parts and its clip. The clips in it stay as they are.",
        effect: "destructive",
    }),
    defineMethod({
        name: "compilation.build",
        params: z.object({ id, quality, confirmed, seen, front }).strict(),
        result: buildAnswer,
        doc: "Renders the clips that changed, joins all of them to the film under the edit, and lays the notes, the transitions, the cards and the music into the edit over it. `path` is that film, without them: compilation.export makes the file that has them. When something that a person did in the editor would be lost, it asks first and does nothing.",
        effect: "reversible",
    }),
    defineMethod({
        name: "compilation.export",
        params: z.object({ id, confirmed, seen, front }).strict(),
        result: buildAnswer,
        doc: "Makes the finished file: what is missing in full quality, joined, with everything on it drawn once. The job's result names the file.",
        effect: "reversible",
    }),
    defineMethod({
        name: "compilation.chapters",
        params: one,
        result: chaptersSchema,
        doc: "The chapters as YouTube takes them: the first at 0:00, at least three, each ten seconds or longer. A shorter clip belongs to the chapter before it.",
        effect: "read",
    }),
    defineMethod({
        name: "compilation.still",
        params: z.object({ id, atSec: sec, width: z.number().int().min(90).max(1920).optional() }).strict(),
        result: z.object({ path: z.string(), atSec: sec }),
        doc: "A picture of one second of the finished video as it is now, with its notes and transitions. It needs a build.",
        effect: "read",
    }),
    defineMethod({
        name: "compilation.card",
        params: z.object({ id, card: z.enum(CARDS), width: z.number().int().min(90).max(1920).optional() }).strict(),
        result: z.object({ path: z.string() }),
        doc: "A picture of the intro or the end as the plan has it now. It needs no build, so a changed word, colour or head can be seen at once.",
        effect: "read",
    }),
    defineMethod({
        name: "compilation.movie",
        params: z.object({ id, entry: id }).strict(),
        result: z.object({ path: z.string(), seconds: sec }),
        doc: "The whole clip of an entry as a movie in the shape of the video, in seconds of the clip as it plays. It is drawn once and used again.",
        effect: "reversible",
    }),
    defineMethod({
        name: "compilation.face",
        params: z.object({ id, entry: id }).strict(),
        result: z.object({ clipId: id, format: id, edit: z.string(), face: z.enum(FACES) }),
        doc: "The edit of one clip in the shape of this video, as a file that the editor opens. What a person changes on its canvas stays for this shape; cuts, words and sound come from the clip itself.",
        effect: "reversible",
    }),
    defineMethod({
        name: "compilation.clippers",
        params: z.object({ streamer: id, shown: z.boolean().optional() }).strict(),
        result: z.object({ streamer: id, shown: z.boolean() }),
        doc: "Whether a note may name the viewer who clipped a moment of this streamer. Without `shown` it only answers.",
        effect: "reversible",
    }),
] as const;
