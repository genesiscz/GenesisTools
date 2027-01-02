import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { hexColor } from "@genesiscz/utils/recording-editor/hex-color";
import { z } from "zod";
import { AUDIENCES } from "../audience/levels";
import { THUMBNAIL_LOOK_IDS } from "./thumbnail-looks/ids";

/**
 * A full video from many clips, as a person wants it. `compilations/<id>/compilation.json` holds this plan and what was
 * built from it; the edit over the whole stands beside the joined movie, as the edit of every clip does.
 */

const sec = z.number().nonnegative();
const id = z.string().min(1).max(80);

/** The axis: how fine the parts are. "draft" plays in the editor, "full" goes out. */
export const QUALITIES = ["draft", "full"] as const;
export type Quality = (typeof QUALITIES)[number];

/** The style of a note that shows none. */
export const NO_NOTE = "none";
export const MOST_NOTE_LINES = 4;

export const noteChoiceSchema = z.object({
    /** A style of the library for notes, or "none". */
    style: z.string().min(1).max(80),
    /** Templates: "{streamer}" is filled from the clip. A line whose fields all say nothing is left out. */
    lines: z.array(z.string().max(200)).max(MOST_NOTE_LINES),
    /** The end of the clip that `delaySec` counts from. */
    at: z.enum(["start", "end"]),
    delaySec: sec.max(600),
    holdSec: z.number().min(0.5).max(600),
    /** Absent: where the format puts a note. `x` is its left edge, its middle or its right edge by `align`. */
    place: z
        .object({
            x: z.number().min(0).max(1),
            y: z.number().min(0).max(1),
            align: z.enum(["left", "center", "right"]),
        })
        .optional(),
    /** The height of its letters as a share of the short side; absent: `NOTE_SIZE`. */
    size: z.number().min(0.02).max(0.2).optional(),
});
export type NoteChoice = z.infer<typeof noteChoiceSchema>;

export const transitionChoiceSchema = z.object({
    /** A transition of the library; "cut" plays none. */
    look: z.string().min(1).max(80),
    /** Absent: the length of the look. */
    ms: z.number().int().min(50).max(2000).optional(),
});
export type TransitionChoice = z.infer<typeof transitionChoiceSchema>;

/** The captions as each clip has them, and no captions at all. Every other value is a caption style of the library. */
export const OWN_CAPTIONS = "own";
export const NO_CAPTIONS = "none";
export const videoCaptionsSchema = z.object({ style: z.string().min(1).max(80) });
export type VideoCaptions = z.infer<typeof videoCaptionsSchema>;

/** The music that plays in the clips themselves: as each clip has it, or out of every clip whose voice can stand alone. */
export const CLIP_MUSIC = ["keep", "out"] as const;
export type ClipMusic = (typeof CLIP_MUSIC)[number];

/** Seconds of the clip's own movie, so a later cut inside the clip leaves the ends on the same pictures. */
export const trimSchema = z.object({ fromSec: sec, toSec: z.number().positive() });
export type Trim = z.infer<typeof trimSchema>;

export const entrySchema = z.object({
    /** Stays with the entry for good. A clip can stand in a compilation twice, as two entries. */
    id,
    clipId: id,
    trim: trimSchema.nullable().default(null),
    /** Null: the default of the compilation. */
    note: noteChoiceSchema.nullable().default(null),
    /** How this entry comes in; null: the default. The first entry has none. */
    transition: transitionChoiceSchema.nullable().default(null),
    /** Null: the default of the compilation. */
    captions: videoCaptionsSchema.nullable().default(null),
});
export type Entry = z.infer<typeof entrySchema>;

export const MOST_HEADS = 4;
/** How the intro or the end is drawn. What is absent follows the video. */
export const cardLookSchema = z.object({
    /** Its ground. */
    color: hexColor.optional(),
    /** Clips whose cut-out heads stand on it. Absent: one of each streamer of the video; empty: none. */
    heads: z.array(id).max(MOST_HEADS).optional(),
    /** A picture file that stands there instead of the colour, the heads and the words. */
    picture: z.string().min(1).optional(),
});
export type CardLook = z.infer<typeof cardLookSchema>;

export const introSchema = z.object({
    title: z.string().trim().min(1).max(120),
    subtitle: z.string().max(200).optional(),
    seconds: z.number().min(0.5).max(15),
    look: cardLookSchema.optional(),
});
export const endSchema = z.object({
    text: z.string().trim().min(1).max(200),
    link: z.string().max(200).optional(),
    seconds: z.number().min(0.5).max(15),
    look: cardLookSchema.optional(),
});
export const musicSchema = z.object({ file: z.string().min(1), volume: z.number().min(0).max(1) });
/** The picture that stands for the video. Without `color` and `heads` the look decides them. */
export const thumbnailSchema = z.object({
    entry: id,
    /** A second of the clip's own movie. */
    atSec: sec,
    text: z.string().max(200),
    /** A way of thumbnail-looks. */
    look: z.enum(THUMBNAIL_LOOK_IDS),
    color: hexColor.optional(),
    /** Clips whose cut-out heads stand on it. Empty: nobody. */
    heads: z.array(id).max(MOST_HEADS).optional(),
});
export type Thumbnail = z.infer<typeof thumbnailSchema>;
export const postSchema = z.object({ title: z.string().max(200), text: z.string().max(10_000) });

/** A stretch of the clip's movie that a part plays, in the order of the part. */
export const playedSchema = z.object({ fromSec: sec, toSec: sec, speed: z.number().positive() });
export type Played = z.infer<typeof playedSchema>;

/** A part of the picture with texts of the clip in it, 0..1 of the canvas, in seconds of the part. */
export const textBandSchema = z.object({
    ...{ fromSec: sec, toSec: sec },
    ...{ left: z.number(), right: z.number(), top: z.number(), bottom: z.number() },
});
export type TextBand = z.infer<typeof textBandSchema>;

/** Where one entry, or a card (cards.ts), lies in the joined movie. */
export const builtPartSchema = z.object({
    entry: id,
    /** Of everything that is seen and heard in it (parts.ts), so an entry that did not change is never rendered twice. */
    key: z.string(),
    fromSec: sec,
    toSec: sec,
    /** What of the clip it plays, so that work of a person on the whole stays on its picture when the clip changes. */
    plays: z.array(playedSchema).default([]),
    /** Where its captions and hooks stand, so that no note covers them. */
    texts: z.array(textBandSchema).default([]),
});
export type BuiltPart = z.infer<typeof builtPartSchema>;

export const builtSchema = z.object({
    movie: z.string(),
    /** Size and time of the movie file; another file under this name is not the one of this build. */
    stamp: z.string(),
    /** The shape that it has. The plan can ask for another one already. */
    format: z.string(),
    parts: z.array(builtPartSchema),
    /** Element of the edit over the whole -> sha of what the plan wrote there (top-items.ts). */
    planned: z.record(z.string(), z.string()),
    at: z.string(),
});
export type Built = z.infer<typeof builtSchema>;

/** What a person decides. Undo and redo step through it. */
export const planSchema = z.object({
    title: z.string().trim().min(1).max(200),
    /** A frame format: "16x9", "9x16", "1x1". */
    format: z.string().refine(isFormat, "is no frame format"),
    entries: z.array(entrySchema),
    defaults: z.object({
        note: noteChoiceSchema,
        transition: transitionChoiceSchema,
        // A plan from before 2026-12-28 20:00 was made with the captions of each clip.
        captions: videoCaptionsSchema.default({ style: OWN_CAPTIONS }),
    }),
    intro: introSchema.nullable().default(null),
    end: endSchema.nullable().default(null),
    music: musicSchema.nullable().default(null),
    /** What every part is brought to before the parts are joined. */
    loudness: z.object({ lufs: z.number().min(-30).max(-8) }),
    thumbnail: thumbnailSchema.nullable().default(null),
    post: postSchema.nullable().default(null),
    /** Who may watch it: one level for all of its clips. Null: each clip keeps its own. */
    audience: z.enum(AUDIENCES).nullable().default(null),
    clipMusic: z.enum(CLIP_MUSIC).default("keep"),
});
export type Plan = z.infer<typeof planSchema>;

export const compilationSchema = planSchema.extend({
    version: z.literal(1),
    id,
    /** The axis is the quality: a draft and a full movie stand beside each other. */
    built: z.object({ draft: builtSchema.optional(), full: builtSchema.optional() }).default({}),
    /**
     * A build that is about to write the edit over the whole. When the edit has reached `revision` it has the places of
     * `built`, else it still has the ones of the build before: a service that is killed between two files loses nothing.
     */
    writing: z
        .object({ quality: z.enum(QUALITIES), revision: z.number().int().nonnegative(), built: builtSchema })
        .nullable()
        .default(null),
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type Compilation = z.infer<typeof compilationSchema>;

function isFormat(value: string): boolean {
    try {
        return formatNamed(value).id === value;
    } catch {
        return false;
    }
}

/** The height of a note's letters, as a share of the short side of the canvas. */
export const NOTE_SIZE = 0.052;

/** The name and what happens, long enough to be read twice, and after the transition has gone. */
export const FIRST_DEFAULTS: Plan["defaults"] = {
    note: {
        ...{ style: "bar-plate", at: "start", delaySec: 0.6, holdSec: 5 },
        lines: ["{streamer}", "{game} · {title}", "clip: {clipper}"],
    },
    transition: { look: "crossfade" },
    captions: { style: "yellow-punch" },
};

/** As loud as the apps play a video. */
export const LOUDNESS_LUFS = -14;

export const noteOf = ({ defaults }: Pick<Plan, "defaults">, entry: Pick<Entry, "note">): NoteChoice =>
    entry.note ?? defaults.note;

export const transitionOf = (
    { defaults }: Pick<Plan, "defaults">,
    entry: Pick<Entry, "transition">
): TransitionChoice => entry.transition ?? defaults.transition;
