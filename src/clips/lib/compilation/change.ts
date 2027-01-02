import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { FRAME_FORMATS, formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { z } from "zod";
import { AUDIENCES, levelNamed } from "../audience/levels";
import { checkLines } from "./fields";
import { newEntry } from "./store";
import {
    type CardLook,
    CLIP_MUSIC,
    cardLookSchema,
    type Entry,
    endSchema,
    introSchema,
    musicSchema,
    type NoteChoice,
    noteChoiceSchema,
    noteOf,
    type Plan,
    postSchema,
    thumbnailSchema,
    transitionChoiceSchema,
    trimSchema,
    type VideoCaptions,
    videoCaptionsSchema,
} from "./types";

const id = z.string().min(1);
const op = <N extends string, S extends z.ZodRawShape>(name: N, shape: S) =>
    z.object({ op: z.literal(name), ...shape }).strict();

/** One change of a plan. The window, the command line and an agent send the same ones, and each is one step of Undo. */
export const planChangeSchema = z.discriminatedUnion("op", [
    op("title", { title: z.string().trim().min(1).max(200) }),
    op("format", { format: id }),
    /** At a place from 0; absent: at the end. */
    op("add", { clipIds: z.array(id).min(1).max(500), at: z.number().int().nonnegative().optional() }),
    op("remove", { entry: id }),
    /** `to` is the place, from 0, that it has afterwards. */
    op("move", { entry: id, to: z.number().int().nonnegative() }),
    /**
     * Null plays the whole clip. Seconds of the clip's movie, or with `clock: "played"` seconds of the clip as its own
     * edit plays it, which is what a person sees and drags.
     */
    op("trim", { entry: id, trim: trimSchema.nullable(), clock: z.enum(["movie", "played"]).optional() }),
    /** What is left out stays as it shows now. Null goes back to the default. */
    op("note", { entry: id, note: noteChoiceSchema.partial().nullable() }),
    op("transition", { entry: id, transition: transitionChoiceSchema.nullable() }),
    /** A caption style of the library, "own" for the ones of the clip, or "none". Null goes back to the default. */
    op("captions", { entry: id, captions: videoCaptionsSchema.nullable() }),
    /** For every entry without a choice of its own. */
    op("defaults", {
        note: noteChoiceSchema.partial().optional(),
        transition: transitionChoiceSchema.optional(),
        captions: videoCaptionsSchema.optional(),
    }),
    /** Without `look` the card keeps the one it has; null draws it as at the start. */
    op("intro", { intro: introSchema.extend({ look: cardLookSchema.nullable().optional() }).nullable() }),
    op("end", { end: endSchema.extend({ look: cardLookSchema.nullable().optional() }).nullable() }),
    op("music", { music: musicSchema.nullable() }),
    op("loudness", { lufs: z.number().min(-30).max(-8) }),
    op("thumbnail", { thumbnail: thumbnailSchema.nullable() }),
    op("post", { post: postSchema.nullable() }),
    /** One level for all of its clips; what somebody turned over in a clip stays. Null: each clip keeps its own. */
    op("audience", { audience: z.enum(AUDIENCES).nullable() }),
    /** Takes the music out of every clip whose voice can stand alone, or leaves each clip as it is. */
    op("clip-music", { clipMusic: z.enum(CLIP_MUSIC) }),
]);
export type PlanChange = z.infer<typeof planChangeSchema>;

/** What the plan alone cannot say: which clips there are, which looks, and when something plays. */
export interface ChangeFacts {
    /** The name of a clip that is there, or null. */
    clipName(clipId: string): string | null;
    hasNoteStyle(style: string): boolean;
    hasTransition(look: string): boolean;
    hasCaptionStyle(style: string): boolean;
    /** Somebody was cut out of this clip. */
    hasHead(clipId: string): boolean;
    /** Seconds of a clip as it plays, as seconds of its movie. */
    toMovie(clipId: string, trim: z.infer<typeof trimSchema>): z.infer<typeof trimSchema>;
}

function entryOf(plan: Plan, entryId: string): { entry: Entry; index: number } {
    const index = plan.entries.findIndex((entry) => entry.id === entryId);
    const entry = plan.entries[index];

    if (!entry) {
        throw new Error(`No entry ${entryId} in this compilation`);
    }

    return { entry, index };
}

const withEntry = (plan: Plan, entryId: string, change: (entry: Entry) => Partial<Entry>): Plan => {
    entryOf(plan, entryId);
    return {
        ...plan,
        entries: plan.entries.map((entry) => (entry.id === entryId ? { ...entry, ...change(entry) } : entry)),
    };
};

function checkedNote(note: NoteChoice, facts: ChangeFacts): NoteChoice {
    checkLines(note.lines);

    if (!facts.hasNoteStyle(note.style)) {
        throw new Error(
            `No style ${note.style} for a note. List them with: ${toolCommand("recorder styles list")} --use note`
        );
    }

    return note;
}

function checkedTransition<T extends { look: string }>(transition: T, facts: ChangeFacts): T {
    if (!facts.hasTransition(transition.look)) {
        throw new Error(
            `No transition ${transition.look}. List them with: ${toolCommand("recorder styles list")} --kind transition`
        );
    }

    return transition;
}

function checkedCaptions(captions: VideoCaptions, facts: ChangeFacts): VideoCaptions {
    if (!facts.hasCaptionStyle(captions.style)) {
        throw new Error(
            `No caption style ${captions.style}. List them with: ${toolCommand("recorder styles list")} --use caption`
        );
    }

    return captions;
}

/** The look that a card has after a change: a window that knows only the words sends none, and then it stays. */
function cardLook(was: CardLook | undefined, wanted: CardLook | null | undefined, facts: ChangeFacts) {
    const look = wanted === undefined ? was : (wanted ?? undefined);
    const without = wanted?.heads?.find((clipId) => !facts.hasHead(clipId));

    if (without !== undefined) {
        throw new Error(`Nobody was cut out of the clip ${without}, so it has no head for a card`);
    }

    return look && Object.keys(look).length > 0 ? { look } : {};
}

/** The plan after a change, and its name for Undo. Pure: what is read of the clips comes in `facts`. */
export function applyChange(plan: Plan, change: PlanChange, facts: ChangeFacts): { plan: Plan; say: string } {
    const nameOf = (entryId: string) => {
        const { entry, index } = entryOf(plan, entryId);
        return facts.clipName(entry.clipId) ?? `clip ${index + 1}`;
    };

    switch (change.op) {
        case "title":
            return { plan: { ...plan, title: change.title }, say: "Title" };
        case "format": {
            const format = formatNamed(change.format);
            return { plan: { ...plan, format: format.id }, say: `Shape: ${format.title}` };
        }
        case "add": {
            const gone = change.clipIds.find((clipId) => facts.clipName(clipId) === null);

            if (gone !== undefined) {
                throw new Error(`No clip ${gone}`);
            }

            const entries = [...plan.entries];
            entries.splice(Math.min(change.at ?? entries.length, entries.length), 0, ...change.clipIds.map(newEntry));
            const [first, ...more] = change.clipIds;
            const say = more.length > 0 ? `Add ${change.clipIds.length} clips` : `Add ${facts.clipName(first ?? "")}`;
            return { plan: { ...plan, entries }, say };
        }
        case "remove": {
            const say = `Remove ${nameOf(change.entry)}`;
            const thumbnail = plan.thumbnail?.entry === change.entry ? null : plan.thumbnail;
            return {
                plan: { ...plan, thumbnail, entries: plan.entries.filter(({ id: name }) => name !== change.entry) },
                say,
            };
        }
        case "move": {
            const { entry } = entryOf(plan, change.entry);
            const entries = plan.entries.filter((item) => item !== entry);
            entries.splice(Math.min(change.to, entries.length), 0, entry);
            return { plan: { ...plan, entries }, say: `Move ${nameOf(change.entry)}` };
        }
        case "trim": {
            const { entry } = entryOf(plan, change.entry);
            const trim =
                change.trim && change.clock === "played" ? facts.toMovie(entry.clipId, change.trim) : change.trim;

            if (trim && trim.toSec - trim.fromSec < SHORTEST_SEC) {
                throw new Error(`An entry plays at least ${SHORTEST_SEC} s`);
            }

            return { plan: withEntry(plan, change.entry, () => ({ trim })), say: `Trim ${nameOf(change.entry)}` };
        }
        case "note": {
            const { note } = change;
            return {
                plan: withEntry(plan, change.entry, (entry) => ({
                    note: note && checkedNote({ ...noteOf(plan, entry), ...note }, facts),
                })),
                say: `Note of ${nameOf(change.entry)}`,
            };
        }
        case "transition": {
            const transition = change.transition && checkedTransition(change.transition, facts);
            return {
                plan: withEntry(plan, change.entry, () => ({ transition })),
                say: `Transition to ${nameOf(change.entry)}`,
            };
        }
        case "captions": {
            const captions = change.captions && checkedCaptions(change.captions, facts);
            return {
                plan: withEntry(plan, change.entry, () => ({ captions })),
                say: `Captions of ${nameOf(change.entry)}`,
            };
        }
        case "defaults": {
            const note = checkedNote({ ...plan.defaults.note, ...change.note }, facts);
            const transition = checkedTransition(change.transition ?? plan.defaults.transition, facts);
            const captions = checkedCaptions(change.captions ?? plan.defaults.captions, facts);
            const what = [change.note && "notes", change.transition && "transitions", change.captions && "captions"];
            return {
                plan: { ...plan, defaults: { note, transition, captions } },
                say: `All ${what.filter(Boolean).join(" and ")}`,
            };
        }
        case "intro": {
            if (!change.intro) {
                return { plan: { ...plan, intro: null }, say: "Intro" };
            }

            const { look, ...words } = change.intro;
            const intro = { ...words, ...cardLook(plan.intro?.look, look, facts) };
            return { plan: { ...plan, intro }, say: "Intro" };
        }
        case "end": {
            if (!change.end) {
                return { plan: { ...plan, end: null }, say: "End" };
            }

            const { look, ...words } = change.end;
            return { plan: { ...plan, end: { ...words, ...cardLook(plan.end?.look, look, facts) } }, say: "End" };
        }
        case "music":
            return { plan: { ...plan, music: change.music }, say: "Music" };
        case "loudness":
            return { plan: { ...plan, loudness: { lufs: change.lufs } }, say: "Loudness" };
        case "thumbnail": {
            if (change.thumbnail) {
                entryOf(plan, change.thumbnail.entry);
            }

            return { plan: { ...plan, thumbnail: change.thumbnail }, say: "Thumbnail" };
        }
        case "post":
            return { plan: { ...plan, post: change.post }, say: "Text of the post" };
        case "audience": {
            const { audience } = change;
            const say = audience ? `Who may watch: ${levelNamed(audience).title}` : "Who may watch: as each clip says";
            return { plan: { ...plan, audience }, say };
        }
        case "clip-music": {
            const { clipMusic } = change;
            const say = clipMusic === "out" ? "Music out of the clips" : "Music of the clips back";
            return { plan: { ...plan, clipMusic }, say };
        }
    }
}

/** Shorter ones have no room for a transition on each side. */
const SHORTEST_SEC = 0.5;

export const FORMAT_IDS = FRAME_FORMATS.map((format) => format.id);
