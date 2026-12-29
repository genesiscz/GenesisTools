import { z } from "zod";
import { TEXT_SIZE_MAX_BEHIND } from "./behind";
import { hexColor } from "./hex-color";
import { keyLookFields, turnSchema } from "./keys";

/**
 * How the letters of a text look and how its words come, light up and go: one look for the captions and for every text
 * of the edit. Each length is a share of the letters' size (em), so a look fits every size. The renderer
 * (Render/TextCard*.swift) draws it, text-layout.ts knows how much room it takes, and looks/ holds the library.
 */

const em = (least: number, most: number) => z.number().min(least).max(most);
const share = z.number().min(0).max(1);
const ms = z.number().int().min(0).max(3000);

export const lookIdSchema = z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "a look's id has small letters, digits and -");

/** An id for a new look. "none" is what takes a look away, so a look of that name could never be chosen. */
export const newLookIdSchema = lookIdSchema.refine(
    (id) => id !== "none",
    '"none" takes a look away, so no look has it'
);

/** `to` makes it a gradient that runs along `angle`: 90 from top to bottom, 0 from left to right. */
const paint = { color: hexColor, to: hexColor.optional(), angle: z.number().min(0).max(360).default(90) };
export const paintSchema = z.object(paint).strict();

export const LOOK_CASES = ["typed", "upper", "lower"] as const;
const typeSchema = z
    .object({
        /** A family of text-fonts/fonts.json. The nearest weight that it has is taken. */
        font: z.string().min(1).max(40).default("inter"),
        weight: z.number().int().min(100).max(900).default(800),
        italic: z.boolean().default(false),
        /** Times the size of the text. */
        size: z.number().min(0.4).max(3).default(1),
        case: z.enum(LOOK_CASES).default("typed"),
        /** false: no loud word of the captions is put into capitals. Absent: the captions decide. */
        loud: z.boolean().optional(),
        spacing: em(-0.1, 0.5).default(0),
        /** The height of a line. Accents above capitals always get their room. */
        line: em(0.7, 2).default(1.12),
        /** Degrees that the letters lean. Below 0 they lean to the left. */
        slant: z.number().min(-20).max(20).default(0),
    })
    .strict();

export const BOX_SHAPES = ["square", "round", "pill", "marker", "paper", "bubble", "underline"] as const;
const boxFields = {
    shape: z.enum(BOX_SHAPES).default("round"),
    ...paint,
    opacity: share.default(1),
    padX: em(0, 1.5).default(0.3),
    padY: em(0, 1).default(0.12),
    /** How round the corners of the shape "round" are. */
    radius: em(0, 1).default(0.2),
    edge: z
        .object({ color: hexColor, width: em(0.01, 0.2) })
        .strict()
        .optional(),
};
const wordBoxSchema = z.object(boxFields).strict();
export const BOX_AROUND = ["text", "line", "word"] as const;

export const BAR_SIDES = ["left", "right", "top", "bottom"] as const;
/** A strip of colour along one side of the box of a text or of a line. It is there too when the box has no opacity. */
const barSchema = z
    .object({
        side: z.enum(BAR_SIDES).default("left"),
        color: hexColor,
        width: em(0.04, 0.6).default(0.14),
        /** How far both its ends stay away from the corners. The corners beside it are no rounder than this. */
        inset: em(0, 0.4).default(0),
    })
    .strict();

/**
 * How the box comes and goes apart from its letters. "wipe": the bar runs along its side, and the box opens from it, or
 * from the left without a bar. "grow": the bar grows from its middle, and a box without a bar opens from its middle.
 */
export const PLATE_WAYS = ["none", "fade", "wipe", "grow"] as const;
const plateComeSchema = z
    .object({
        how: z.enum(PLATE_WAYS).default("wipe"),
        ms: ms.default(420),
        /** So much of that the bar is alone, first when it comes and last when it leaves. 0: it comes with the box. */
        barMs: ms.default(100),
        /** The box starts so long before the letters. When it leaves, the letters are gone so long before the end. */
        leadMs: ms.default(180),
    })
    .strict();
const plateLeaveSchema = z.object({ how: z.enum(PLATE_WAYS).default("wipe"), ms: ms.default(320) }).strict();

/** What is different on one line of the text as it was typed, also when that line is broken into several. */
const rowSchema = z
    .object({
        /** Times the size of the letters. */
        size: z.number().min(0.3).max(1.5).optional(),
        font: z.string().min(1).max(40).optional(),
        weight: z.number().int().min(100).max(900).optional(),
        case: z.enum(LOOK_CASES).optional(),
        fill: paintSchema.optional(),
        opacity: share.optional(),
        /** The paint behind this line, for a box around each line. */
        box: z
            .object({ ...paint, opacity: share.default(1) })
            .strict()
            .optional(),
    })
    .strict();
export type TextRow = z.infer<typeof rowSchema>;

export const COME_WAYS = ["none", "fade", "pop", "rise", "drop", "slide", "zoom", "blur", "type"] as const;
export const COME_PARTS = ["text", "line", "word", "letter"] as const;
/** "all": every word stands there from the start. "said": a word comes when it is said, and stays. */
export const SHOW_WORDS = ["all", "said"] as const;
export const STAY_WAYS = ["wave", "float", "shake", "pulse", "flicker"] as const;
export const LEAVE_WAYS = ["none", "fade", "pop", "rise", "drop", "slide", "zoom", "blur"] as const;

export const textLookSchema = z
    .object({
        title: z.string().trim().min(1).max(60).optional(),
        /** The style of the library that this look is a copy of. */
        from: z
            .object({ style: lookIdSchema, revision: z.number().int().min(1) })
            .strict()
            .optional(),
        type: typeSchema.prefault({}),
        fill: paintSchema.prefault({ color: "#FFFFFF" }),
        /** From the letters outwards. */
        outline: z
            .array(z.object({ color: hexColor, width: em(0.01, 0.4) }).strict())
            .max(3)
            .default([]),
        shadow: z
            .object({
                color: hexColor.default("#000000"),
                opacity: share.default(0.8),
                x: em(-0.5, 0.5).default(0),
                y: em(-0.5, 0.5).default(0.06),
                blur: em(0, 1).default(0.15),
                /** The shadow fills the way from the letters to its place, so the letters look like blocks. */
                solid: z.boolean().default(false),
            })
            .strict()
            .optional(),
        glow: z
            .object({ color: hexColor, size: em(0.02, 1).default(0.3), strength: share.default(0.8) })
            .strict()
            .optional(),
        box: z
            .object({
                around: z.enum(BOX_AROUND).default("line"),
                ...boxFields,
                bar: barSchema.optional(),
                /** Without it the box comes with its letters. */
                come: plateComeSchema.optional(),
                /** Without it the box leaves with its letters. With it they go back the way they came, the last line first. */
                leave: plateLeaveSchema.optional(),
            })
            .strict()
            .optional(),
        rows: z.array(rowSchema).max(4).optional(),
        /** How many words stand together. 0 is no limit. */
        card: z
            .object({
                words: z.number().int().min(0).max(14).default(4),
                letters: z.number().int().min(0).max(90).default(22),
                lines: z.number().int().min(0).max(4).default(2),
                /** Each word on a line of its own, and every line as wide as the widest. */
                stack: z.boolean().default(false),
                turn: z.number().min(-15).max(15).default(0),
            })
            .strict()
            .prefault({}),
        show: z.enum(SHOW_WORDS).default("all"),
        come: z
            .object({
                how: z.enum(COME_WAYS).default("fade"),
                by: z.enum(COME_PARTS).default("text"),
                ms: ms.default(140),
                /** From one part to the next, when they do not come with the voice. */
                gapMs: ms.default(40),
                /** How far a "pop" goes over its size before it rests. */
                spring: share.default(0.3),
            })
            .strict()
            .prefault({}),
        /** What it does while it stands. */
        stay: z
            .object({ how: z.enum(STAY_WAYS), size: em(0.01, 0.5).default(0.08), ms: ms.default(1200) })
            .strict()
            .optional(),
        /** The word that is said now. */
        said: z
            .object({
                fill: paintSchema.optional(),
                /** The colour runs through the word as long as it is said. */
                along: z.boolean().default(false),
                /** The words before it keep the colour. */
                keep: z.boolean().default(false),
                size: z.number().min(0.7).max(1.8).default(1),
                lift: em(0, 0.5).default(0),
                box: wordBoxSchema.optional(),
                /** The box glides from word to word. */
                glide: z.boolean().default(false),
                /** How strong the words are that nobody has said yet. */
                before: share.default(1),
            })
            .strict()
            .optional(),
        /** The one word of a card that matters most. */
        accent: z
            .object({
                fill: paintSchema.optional(),
                size: z.number().min(0.7).max(2).default(1),
                turn: z.number().min(-15).max(15).default(0),
                box: wordBoxSchema.optional(),
            })
            .strict()
            .optional(),
        /** A text that is shouted. */
        shout: z
            .object({
                fill: paintSchema.optional(),
                size: z.number().min(1).max(2).default(1.2),
                shake: em(0, 0.3).default(0.05),
            })
            .strict()
            .optional(),
        /** The letters of the first speaker, the second and so on. Empty: everybody speaks in `fill`. */
        speakers: z.array(hexColor).max(6).default([]),
        leave: z
            .object({ how: z.enum(LEAVE_WAYS).default("fade"), ms: ms.default(120) })
            .strict()
            .prefault({}),
    })
    .strict();
export type TextLook = z.infer<typeof textLookSchema>;
/** A look as a person writes it: what is left out is the default. */
export type TextLookInput = z.input<typeof textLookSchema>;

/** What a row changes in the letters of its line. A line after the last row looks as the last row. */
export function rowOf(look: Pick<TextLook, "rows">, line: number): TextRow | undefined {
    return look.rows?.[Math.min(line, look.rows.length - 1)];
}

/** One word of a text in another colour: `word` counts from 0, split at spaces and line ends. Without a colour it takes the look's accent. */
export const textAccentSchema = z.object({ word: z.number().int().nonnegative(), color: hexColor.optional() }).strict();
export const TEXT_VOICES = ["shout"] as const;
export const TEXT_TRACK_MAX = 600;
/** The height of a text as a share of the canvas's short side; only behind the person, or as nothing but emoji, may it be over 0.15 (textSizeMax). */
export const textSizeSchema = z.number().min(0.02).max(TEXT_SIZE_MAX_BEHIND);
const wholeUs = z.number().int().nonnegative();

/** What a text of the edit says about its look (textNoteSchema in project.ts). */
export const textLookFields = {
    /** A look of the edit's `looks`. It replaces `style`. */
    look: lookIdSchema.optional(),
    /** The colour of its letters, in place of the look's. */
    color: hexColor.optional(),
    accent: textAccentSchema.optional(),
    /** When each word is said, one entry for each word of the text. Another count is read as no times at all. */
    words: z
        .array(z.object({ fromUs: wholeUs, toUs: wholeUs }).strict())
        .max(120)
        .optional(),
    voice: z.enum(TEXT_VOICES).optional(),
    /** Who says it, from 0: the look's `speakers` have a colour for each. */
    speaker: z.number().int().min(0).max(5).optional(),
    /** How strongly the whole text is seen, over what its look says. Absent: fully. */
    opacity: share.optional(),
    /** Degrees, clockwise, about its middle, over the turn of its look. Absent: none. */
    turn: turnSchema.optional(),
    /**
     * Its centre over time, in time order, each reached as its `ease` says, and the ends hold. It wins over x and y, and
     * over size, opacity and turn where the keys say them.
     */
    track: z
        .array(
            z.object({ atUs: wholeUs, x: share, y: share, size: textSizeSchema.optional(), ...keyLookFields }).strict()
        )
        .min(1)
        .max(TEXT_TRACK_MAX)
        .optional(),
};
export type TextLookFields = z.infer<z.ZodObject<typeof textLookFields>>;
