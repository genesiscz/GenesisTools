import { type EditOp, editOpSchema } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { splitBleeps } from "./audience/split-old";
import type { Clip } from "./clip";
import { clockStepSchema } from "./clock";
import type { EditMusic } from "./edit-music";
import type { Box } from "./facts";
import { readJsonFile, writeJsonFile } from "./json-file";
import type { LayoutSpan } from "./layout";
import { type ClipLook, clipLookSchema } from "./look";
import { madeItemSchema } from "./made-item";
import type { OwnStyle } from "./own-styles";
import type { Pair } from "./pair";
import { optionSchema, paramValuesSchema, type ReadValues } from "./params";
import { proposalsPathFor } from "./paths";
import type { Told } from "./reader/reader-check";
import type { Liked } from "./scenes/for-format";
import { clipScenesSchema } from "./scenes/spans";
import type { StreamerMemory } from "./streamer-memory";

export const PROPOSAL_SIZES = ["small", "large", "star"] as const;
export const PROPOSAL_STATES = ["proposed", "accepted", "dropped"] as const;

/** One of several versions of the same proposal. A person takes one, exports, and can take the next. */
export const variantSchema = z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    title: z.string(),
    reason: z.string(),
    ops: z.array(editOpSchema),
    /** The controls that this version sets to something else than the others. */
    values: paramValuesSchema.optional(),
});
export interface Variant extends Omit<z.infer<typeof variantSchema>, "ops"> {
    ops: EditOp[];
}

export const proposalSchema = z.object({
    id: z.string(),
    effect: z.string(),
    atSec: z.number().nonnegative(),
    toSec: z.number().positive(),
    size: z.enum(PROPOSAL_SIZES),
    /** One sentence for the person: what and why. */
    reason: z.string(),
    score: z.number(),
    /** Operations of `tools recorder apply`; empty for a warning, which has nothing to draw. */
    ops: z.array(editOpSchema),
    /** Versions to choose from; `accept <id>:<variant>` takes one. Absent: there is only `ops`. */
    variants: z.array(variantSchema).optional(),
    /** The version that `ops` holds now. */
    variant: z.string().optional(),
    state: z.enum(PROPOSAL_STATES),
    /** It is listed and it never comes by itself: why, what to ask a person, and the one step that repairs it. */
    held: z.object({ reason: z.string(), question: z.string(), command: z.string() }).optional(),
    /** A guard wrote it into the edit without a click. It is done once: after an undo it stays open. */
    byItself: z.boolean().optional(),
    /** The second that the effect found. A person who moves the effect in time does not change it. Absent: `atSec`. */
    momentSec: z.number().nonnegative().optional(),
    /** Every control of the effect with the value that it has here. Null: the effect has nothing to say about it. */
    values: paramValuesSchema.optional(),
    /** The controls that a person changed for this one. */
    tuned: paramValuesSchema.optional(),
    /** What a choice can be when the clip decides that (which message, which moment). */
    options: z.record(z.string(), z.array(optionSchema)).optional(),
    /** A person put it there, whatever its condition says. */
    byHand: z.boolean().optional(),
    /** A person wants this effect in every clip, and this is its best place here. */
    always: z.literal(true).optional(),
    /** A person changed it in the recorder's own editor, so the controls do not say what the clip shows. */
    changedInEditor: z.boolean().optional(),
    /** A person took it apart: its elements are his, and nothing of the tool moves, tunes or removes them again. */
    apart: z.literal(true).optional(),
});
export interface Proposal extends Omit<z.infer<typeof proposalSchema>, "ops" | "variants"> {
    ops: EditOp[];
    variants?: Variant[];
}

export const tunedEntrySchema = z.object({
    effect: z.string(),
    momentSec: z.number().nonnegative(),
    values: paramValuesSchema,
    /** A person put it there, whatever its condition says. */
    added: z.literal(true).optional(),
});
export type TunedEntry = z.infer<typeof tunedEntrySchema>;

export const proposalsFileSchema = z.object({
    version: z.literal(1),
    movie: z.string(),
    proposals: z.array(proposalSchema),
    /** The big switches that a person set for this clip; the others follow the taste (taste.ts). */
    look: clipLookSchema.partial().optional(),
    /** What a person changed, by effect and moment. It stays when a scan loses the moment for a while. */
    tuned: z.array(tunedEntrySchema).optional(),
    /** What each accepted proposal put into the edit, item by item (edit-takes.ts). */
    made: z.record(z.string(), z.array(madeItemSchema)).optional(),
    /** What accepted proposals changed about what plays, the oldest first (clock.ts). */
    clock: z.array(clockStepSchema).optional(),
    /** The edit that this list belongs to (clip-state.ts). After an undo the edit is another one. */
    edit: z.string().optional(),
    /** What a person chose about the scenes: the boxes and the layout of each stretch, and where one ends. */
    scenes: clipScenesSchema.optional(),
    /** By effect: the numbers of its condition that a person moved in this clip. */
    when: z.record(z.string(), paramValuesSchema).optional(),
    /** Who may watch the clip: what he said about single words (audience/). The level itself is in `look`. */
    audience: z
        .object({
            /** By the second at which a word begins: he turned it over, and no level turns it back. */
            hand: z.array(
                z.object({
                    atSec: z.number().nonnegative(),
                    hidden: z.boolean(),
                    /** Absent: a word. A scream is made softer, and the same second can have both. */
                    kind: z.literal("scream").optional(),
                })
            ),
            /** How words are hidden in this clip, where nobody chose something else for one of them. */
            how: paramValuesSchema.optional(),
        })
        .optional(),
});
export type ProposalsFile = z.infer<typeof proposalsFileSchema>;

/** A list as it was saved, in the shape of today. Every reader of a saved list goes through here. */
export const listOfToday = (saved: ProposalsFile): ProposalsFile => splitBleeps(saved);

/** A part of the picture that a text of an accepted proposal covers for a time. */
export interface StandingText {
    effect: string;
    fromSec: number;
    toSec: number;
    box: Box;
}

/** A time in which a word is hidden. `letters` is a way of audience/letter-ways.ts. */
export interface HiddenSpan {
    fromSec: number;
    toSec: number;
    /** When the word begins that it is about. The time around it can reach into a word that nobody wants to hide. */
    wordSec: number;
    /** The word itself; empty when nobody knows it. */
    text: string;
    /** A person drew the time himself, so every word in it is hidden. */
    isWhole: boolean;
    letters: string;
    instead: string | null;
}

/** What an effect may know beside the facts. */
export interface ClipContext {
    clip: Clip | null;
    streamer: StreamerMemory | null;
    language: string | null;
    source: { width: number; height: number };
    canvas: { width: number; height: number };
    /** The frame format of the canvas (clip-format.ts). Absent: the clip's own shape. */
    format?: string;
    /** What a person chose for the clip's own shape, in the layouts of this format (scenes/for-format.ts). */
    likes?: readonly Liked[];
    /** Where the face and the game stand in the picture over time, as the layouts that are still possible give it. */
    layout: LayoutSpan[];
    /** The parts of the movie that the edit keeps. A cut made in the editor can end inside a laugh too. */
    kept: Array<{ fromSec: number; toSec: number }>;
    /** The editor's own captions are on, so an effect that writes captions has to switch them off. */
    editorCaptions: boolean;
    /** Everybody who wrote in the chat. A message with one of these names in it never reaches the picture. */
    viewers: ReadonlySet<string>;
    /** A clean clip: no swearing from chat in the picture either. Slurs never show, with or without it. */
    cleanChat?: boolean;
    /** The story that a reader found in the words, on the clock of the movie (reader/told.ts). */
    told?: Told | null;
    /** The same moment from another streamer, when `tools clips pair` found it. */
    pair?: Pair | null;
    /** The music that a person put under the clip, on the clock of the finished clip. */
    music?: EditMusic | null;
    /** The parts of the movie's own sound that a person muted in the editor. What an effect hides is in `hidden`. */
    muted?: Array<{ id?: string; fromSec: number; toSec: number }>;
    /** What the effect "bleep" hides, and what the captions write there. */
    hidden?: readonly HiddenSpan[];
    /** Words that a person judged himself, for this streamer or for all: rude ones, and ones that are none. */
    swears?: { always: readonly string[]; never: readonly string[] };
    /** The programme of the streamer that allows edited clips of him, from his profile. Null: nobody said yes. */
    permission?: string | null;
    /** The part of the picture that texts stay inside (safe-zone.ts); without it, the safe zone. */
    safeZone?: Box;
    /** The texts of other effects that stand in the clip already. A text that is placed now keeps off them. */
    standing?: readonly StandingText[];
    /** The texts that a person wrote in the editor. */
    byHand?: ReadonlyArray<Omit<StandingText, "effect">>;
    /** The caption styles that the person saved (own-styles.ts), beside the library. */
    ownStyles?: readonly OwnStyle[];
    /** What the streamer's profile warns about, when one is set up. */
    risks?: readonly string[];
    /** What each control of an effect is set to in this clip, after the taste, the streamer and the person. */
    values: ReadValues;
    look: ClipLook;
}

export function readProposals(movie: string): ProposalsFile | undefined {
    const saved = readJsonFile(proposalsPathFor(movie), proposalsFileSchema);
    return saved && listOfToday(saved);
}

export function saveProposals(file: ProposalsFile): ProposalsFile {
    return writeJsonFile(proposalsPathFor(file.movie), proposalsFileSchema, file);
}
