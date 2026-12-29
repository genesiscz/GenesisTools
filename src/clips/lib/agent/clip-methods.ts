import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { AUDIENCES } from "../audience/levels";
import { FOLLOWS } from "../caption-follow";
import { CLIP_PLATFORMS } from "../channels";
import { EXPORT_LOUDNESS } from "../export-loudness";
import { boxSchema } from "../facts";
import { clipLookSchema } from "../look";
import { paramValueSchema } from "../params";
import { LAYOUT_IDS, partBoxesSchema } from "../scenes/layouts";
import { CLOCKS } from "./clock";
import { MOST_FRAMES } from "./looks";

const FOLLOW_IDS = FOLLOWS.map((follow) => follow.id);
const second = z.number().nonnegative();
const share = z.number().min(0).max(1);
export const range = { from: second.optional(), to: second.optional() };
const clock = z.enum(CLOCKS).optional();
/** Also outside of what is loaded: 3 seconds before the first one is -3. */
const anySecond = z.number().optional();
const looks = { still: z.boolean().optional(), dry: z.boolean().optional() };
const seen = z.object({ still: z.boolean().optional() }).strict();
const options = z.object(looks).strict().optional();
const wordOptions = z
    .object({ ...looks, always: z.boolean().optional() })
    .strict()
    .optional();
const frames = z.number().int().min(1).max(MOST_FRAMES).optional();
const show = z.enum(["result", "source", "both"]).optional();
const ids = z.union([z.string(), z.array(z.string()).min(1)]);
const values = z.record(z.string(), paramValueSchema.nullable());
const nothing = z.object({}).strict();
const textShape = {
    ...range,
    x: share.optional(),
    y: share.optional(),
    size: z.number().min(0.02).max(0.3).optional(),
    width: z.number().min(0.15).max(0.95).optional(),
};
const CHANGED = "{ did, dry?, changed: string[], seconds, lookAt?: { from, to }, warnings?, offers?, still? }";
const STRIP = "{ path, width, height, from, to, frames: string[], renderSec }";
const MOMENTS = "moments: { from, to, strong, what, came, why? }[]";

/** The methods of one effect of a clip. */
export const effectMethods = [
    defineMethod({
        name: "info",
        params: nothing,
        result: z.unknown(),
        resultName: "{ id, what, about, from, to, state, why, versions?, set: { <control>: { is, label, takes } } }",
        doc: "The effect, why it is there, and every control with its value now and what it takes.",
        effect: "read",
    }),
    defineMethod({
        name: "set",
        params: z.object({ values, options }).strict(),
        positional: ["values", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: 'Changes controls of the effect: effect("punch-in").set({ strength: 1.3 }). An effect that was only offered is in the clip afterwards. null gives a control back to the director.',
        effect: "reversible",
    }),
    defineMethod({
        name: "reset",
        params: z.object(looks).strict(),
        result: z.unknown(),
        resultName: CHANGED,
        doc: "Puts every control back as the director made it.",
        effect: "reversible",
    }),
    defineMethod({
        name: "remove",
        params: z.object(looks).strict(),
        result: z.unknown(),
        resultName: CHANGED,
        doc: "Takes the effect out of the clip. It is offered again.",
        effect: "reversible",
    }),
    defineMethod({
        name: "when",
        params: z.object({ values: values.optional(), options }).strict(),
        positional: ["values", "options"],
        result: z.unknown(),
        resultName: `{ effect, comes, set: { <number>: { is, label, takes } }, ${MOMENTS} }`,
        doc: 'When the effect comes by itself, in words, with its numbers and the moments of this clip. With other numbers it comes at exactly the moments that fit now: when({ "laugh-over": 0.3 }); { dry: true } only tells which they are.',
        effect: "reversible",
    }),
    defineMethod({
        name: "why",
        params: nothing,
        result: z.unknown(),
        resultName: `{ effect, what, came, why, comes?, notByHand?, ${MOMENTS} }`,
        doc: "Why it came or did not come, with each moment that it looked at.",
        effect: "read",
    }),
    defineMethod({
        name: "strip",
        params: z.object({ frames, show }).strict(),
        result: z.unknown(),
        resultName: STRIP,
        doc: "The strip of the seconds of this effect, with half a second around them.",
        effect: "read",
    }),
];

/** Looking at a clip. */
const lookMethods = [
    defineMethod({
        name: "info",
        params: nothing,
        result: z.unknown(),
        resultName:
            "{ title, streamer, seconds, plays, more, pieces, wholeClip, effects, texts, offers, warnings, words, scanned, exports }",
        doc: "What the clip is now: its length, what plays, how much more the recording has, which effects and texts are in it (with their ids and places), how many more are offered, whether its words are known.",
        effect: "read",
    }),
    defineMethod({
        name: "strip",
        params: z.object({ ...range, clock, frames, show }).strict(),
        result: z.unknown(),
        resultName: STRIP,
        doc: 'THE way to look: pictures of the finished clip side by side, each with its second, the effects that are on and the words until the next picture. No range shows the whole clip. show "both" puts the source above the result. Ask for a short range with 8 to 12 frames to judge a moment.',
        effect: "read",
    }),
    defineMethod({
        name: "still",
        params: z
            .object({
                at: second,
                options: z
                    .object({ source: z.boolean().optional(), width: z.number().int().min(120).max(1080).optional() })
                    .strict()
                    .optional(),
            })
            .strict(),
        positional: ["at", "options"],
        result: z.unknown(),
        resultName: "{ path, width, height, atSec, plays, on, said, renderSec }",
        doc: "One picture of the finished clip at a second, large enough to read a text; { source: true } shows the stream as it was.",
        effect: "read",
    }),
    defineMethod({
        name: "movie",
        params: z.object({ ...range, clock }).strict(),
        result: z.unknown(),
        resultName: "{ path, seconds, from, to, renderSec }",
        doc: "A small movie of a part with its sound, at most 60 s, for somebody who can play it. To see movement yourself, take strip() over one or two seconds.",
        effect: "read",
    }),
    defineMethod({
        name: "sound",
        params: z.object({ ...range, clock }).strict(),
        result: z.unknown(),
        resultName: "{ from, to, rows: string[], loudness, loudest, quiet, heard, renderSec }",
        doc: "The sound as text: a row for every five seconds with one bar for each quarter second and the words, the loudness (LUFS), the loudest seconds, silences, laughs and shouts.",
        effect: "read",
    }),
    defineMethod({
        name: "compare",
        params: z.object({ ...range, frames: z.number().int().min(1).max(8).optional() }).strict(),
        result: z.unknown(),
        resultName: "{ did, changed: string[], path?, width?, height?, seconds?, renderSec? }",
        doc: "Before and after the last change, the same seconds one above the other, and what changed in words.",
        effect: "read",
    }),
    defineMethod({
        name: "check",
        params: nothing,
        result: z.unknown(),
        resultName:
            '{ findings: { id, sec, plays, sees, weight: "stops" | "fix" | "taste", fix?, advice?, picture? }[], allowed, notSeen, renderSec }',
        doc: "Looks at the finished clip like a careful editor: texts over faces or under an app's buttons, cut lines, dark or frozen parts, strips of other windows, loudness, silence, a weak first second, too much at once, the director's warnings. A finding with fix can be done by fix(id); the pictures show the place.",
        effect: "read",
    }),
];

/** Words and effects. */
const effectsMethods = [
    defineMethod({
        name: "words",
        params: z.object(range).strict(),
        result: z.unknown(),
        resultName: '{ n, from, to, text, fixed?: true | "from his list" }[]',
        doc: "What is said, line by line, with its number and seconds. Empty when nobody wrote it down.",
        effect: "read",
    }),
    defineMethod({
        name: "words.fix",
        params: z.object({ n: z.number().int().positive(), text: z.string().max(300), options: wordOptions }).strict(),
        positional: ["n", "text", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: "Corrects a line of words() by its number; an empty text hides it. Captions and every other accepted effect that shows words are built again with it, as one step. { always: true } remembers it for this streamer at once.",
        effect: "reversible",
    }),
    defineMethod({
        name: "words.replace",
        params: z
            .object({ find: z.string().min(1).max(100), replace: z.string().max(100), options: wordOptions })
            .strict(),
        positional: ["find", "replace", "options"],
        result: z.unknown(),
        resultName: `${CHANGED} & { replaced }`,
        doc: 'Corrects a word or a phrase everywhere in this clip, whole words only, and answers how many places it was: words.replace("quér", "kvér"). Captions and effects follow, as one step. { always: true } remembers it for this streamer at once; without it, after the same correction twice.',
        effect: "reversible",
    }),
    defineMethod({
        name: "effects",
        params: z.object({ state: z.enum(["all", "in", "offered"]).optional() }).strict(),
        result: z.unknown(),
        resultName: '{ id, what, from, to, state: "in the clip" | "offered" | "warning", why, score, versions? }[]',
        doc: "The effects in the clip and the ones that the director offers, each with its reason. take() puts an offered one into the clip.",
        effect: "read",
    }),
    defineMethod({
        name: "effect",
        params: z.object({ name: z.string().min(1) }).strict(),
        positional: ["name"],
        result: z.unknown(),
        resultName: "Effect",
        doc: 'One effect to change, by its id ("punch-in-66") or its name ("punch-in"): info(), set({ … }), reset(), remove(), when(), why(), strip().',
        effect: "read",
    }),
    defineMethod({
        name: "why",
        params: z.object({ effect: z.string().optional() }).strict(),
        positional: ["effect"],
        result: z.unknown(),
        resultName:
            "{ came: { effect, why }[], not: { effect, why }[], others: { why, effects }[], byHand }, or for one effect { effect, what, came, why, comes?, notByHand?, moments }",
        doc: 'Every effect of the tool with the reason why it came or did not come in this clip, and which ones add() can put by hand. why("punch-in") tells about one, with each moment that it looked at.',
        effect: "read",
    }),
    defineMethod({
        name: "signals",
        params: z.object({ ...range, signal: z.string().optional(), least: share.optional() }).strict(),
        result: z.unknown(),
        resultName: "{ signals: { signal, moments: { from, to, strong, sure, what }[], more?, none? }[], quiet? }",
        doc: "What effects can react to in this clip, the strongest moments first: laughs, shouts, loud seconds, an open mouth, a face that leans in, a change of the picture, a pause, chat. It is the quickest way to the best second. quiet names the signals without a moment here; With { signal } it answers one of them whole, or why it has none.",
        effect: "read",
    }),
    defineMethod({
        name: "take",
        params: z.object({ ids, options }).strict(),
        positional: ["ids", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: 'Puts one or more offered effects into the clip as one change; "three-hooks-0:laughs" takes one version.',
        effect: "reversible",
    }),
    defineMethod({
        name: "add",
        params: z
            .object({
                effect: z.string(),
                options: z.object({ at: second, ...looks }).catchall(paramValueSchema.nullable()),
            })
            .strict(),
        positional: ["effect", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: 'Puts an effect at a second that you choose, whether it would come there or not: add("punch-in", { at: 12.3, strength: 1.3 }). The other fields are controls of the effect. why().byHand lists what can be put by hand.',
        effect: "reversible",
    }),
    defineMethod({
        name: "remove",
        params: z.object({ ids, options }).strict(),
        positional: ["ids", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: "Takes one or more effects out of the clip as one change, or single things by their ids in info(): a text, a zoom, a layer, a blur.",
        effect: "reversible",
    }),
    defineMethod({
        name: "look",
        params: clipLookSchema.partial().extend(looks).strict(),
        result: z.unknown(),
        resultName: `{ <switch>: { is, takes, not? } }, or after a change ${CHANGED}`,
        doc: 'The big switches, all of them without a parameter, or a change: look({ layout: "face", zooms: "none" }). layout: steady (face above, game below), moving, face, whole; zooms and chat: none, few, many; captions: true, false; mode: how freely effects come by themselves; audience: who may watch it, see audience().',
        effect: "reversible",
    }),
    defineMethod({
        name: "audience",
        params: z
            .object({
                level: z.enum(AUDIENCES).optional(),
                hide: z.array(z.union([z.string(), z.number()])).optional(),
                hear: z.array(z.union([z.string(), z.number()])).optional(),
                back: z.boolean().optional(),
                mix: z.string().optional(),
                values: values.optional(),
                only: z.array(z.union([z.string(), z.number()])).optional(),
                ...looks,
            })
            .strict(),
        result: z.unknown(),
        resultName: `{ level, levels: { id, say }[], words: { id, at, says, now, by, how? }[], say, mixes }, or after a change ${CHANGED}`,
        doc: 'Who may watch the clip. Without a parameter: its level, what each level would change, and every rude word and scream. A change, all in one step: audience({ level: "every-app" }), { hide: ["word", 12.3] } or { hear: [...] } for single words (a second, an id, or the word itself, also a harmless one), { back: true } gives them back to the level, { mix: "duck", values: { letters: "stars" }, only: [12.3] } says how they are hidden. What a person turned over stays when the level changes, so ask before you turn his words.',
        effect: "reversible",
    }),
    defineMethod({
        name: "layouts",
        params: z.object({ at: second.optional() }).strict(),
        positional: ["at"],
        result: z.unknown(),
        resultName:
            "{ stretches: { from, to, layout, chosen?, picture, webcam, sure }[], for: { from, to }, can: string[], cannot: string[], set? }",
        doc: "How the stream's picture is arranged over the clip, the layout of each stretch, and every layout that the stretch at a second (or the longest one) can have, with what a careful editor would say about it.",
        effect: "read",
    }),
    defineMethod({
        name: "layout",
        params: z
            .object({
                layout: z.enum([...LAYOUT_IDS, "auto"]),
                options: z
                    .object({
                        at: second.optional(),
                        boxes: partBoxesSchema.optional(),
                        values: values.optional(),
                        replace: z.boolean().optional(),
                        ...looks,
                    })
                    .strict()
                    .optional(),
            })
            .strict(),
        positional: ["layout", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: 'Gives the whole clip, or the stretch at a second, another layout: layout("small-camera"), layout("detail", { at: 12, boxes: { detail: { x, y, width, height } } }). boxes are parts of the stream\'s own picture, values are controls of the layout (layouts().set). "auto" gives the choice back to look().',
        effect: "reversible",
    }),
    defineMethod({
        name: "layout.try",
        params: z
            .object({
                layouts: z.array(z.enum(LAYOUT_IDS)).min(1).max(8),
                options: z.object({ at: second.optional() }).strict().optional(),
            })
            .strict(),
        positional: ["layouts", "options"],
        result: z.unknown(),
        resultName: "{ path, width, height, atSec, layouts, renderSec }",
        doc: 'One second of this clip in several layouts, side by side in one picture: layout.try(["split", "half", "small-camera", "round-camera"], { at: 12 }). Nothing changes.',
        effect: "read",
    }),
    defineMethod({
        name: "webcam",
        params: z
            .object({
                box: boxSchema.nullable(),
                options: z
                    .object({ at: second.optional(), ...looks })
                    .strict()
                    .optional(),
            })
            .strict(),
        positional: ["box", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: "Says where the webcam stands in the stream's own picture. When layouts() says that there is none, or the strip shows a layout beside the face, look at still(at, { source: true }), read the window off it (shares of that picture, 0 to 1 from the top left) and give the box: its sides move to the nearest clear edges, and the clip is laid out anew. null: there is no webcam. { at } means one stretch only. It counts for this clip.",
        effect: "reversible",
    }),
    defineMethod({
        name: "captions",
        params: z
            .object({
                style: z.string().optional(),
                options: z
                    .object({
                        stands: z.enum(FOLLOW_IDS).optional(),
                        changes: values.optional(),
                        ...looks,
                    })
                    .strict()
                    .optional(),
            })
            .strict(),
        positional: ["style", "options"],
        result: z.unknown(),
        resultName: `{ now, styles: string[], stands: string[], cannot: string[], set? }, or after a change ${CHANGED}`,
        doc: 'How the spoken words look. Without a parameter: the style now, every style in one line, where captions can stand, and the controls. captions("karaoke") takes a style, { stands: "seam" } another place, { changes: { color: "#ffd400" } } a control. look({ captions: false }) takes them out.',
        effect: "reversible",
    }),
    defineMethod({
        name: "captions.try",
        params: z
            .object({
                styles: z.array(z.string()).min(1).max(8),
                options: z.object({ at: second.optional() }).strict().optional(),
            })
            .strict(),
        positional: ["styles", "options"],
        result: z.unknown(),
        resultName: "{ path, width, height, atSec, styles, renderSec }",
        doc: 'One second of this clip in several caption styles, at most 8, side by side in one picture: captions.try(["plate", "karaoke", "yellow-punch", "film"]). Nothing changes. Without { at } it takes the longest line.',
        effect: "read",
    }),
    defineMethod({
        name: "scene",
        params: z.object({ at: second, there: z.boolean().optional(), options }).strict(),
        positional: ["at", "there", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: "The stream's picture changes at this second and the scan missed it (another scene, the webcam moved), so that both stretches can have their own layout; scene(at, false) takes the change next to it away.",
        effect: "reversible",
    }),
    defineMethod({
        name: "mode",
        params: z.object({ mode: clipLookSchema.shape.mode, options }).strict(),
        positional: ["mode", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: "How freely the director works: careful (few effects at sure moments), normal, wild. What you changed yourself stays.",
        effect: "reversible",
    }),
    defineMethod({
        name: "scan",
        params: z.object({ person: z.boolean().optional() }).strict(),
        result: z.unknown(),
        resultName: "the rows of effects()",
        doc: "Finds faces, texts, laughs, loud moments and music in the clip and offers effects anew. start() has done it; do it again after trim() has loaded more. { person: true } also cuts the person out of the picture, which the effects cut-out, word-behind and depth-move need; that takes one to three minutes more.",
        effect: "reversible",
    }),
];

/** Changing and finishing a clip. */
const changeMethods = [
    defineMethod({
        name: "text",
        params: z
            .object({
                text: z.string().min(1).max(200),
                options: z
                    .object({
                        ...textShape,
                        style: z.enum(["plain", "plate"]).optional(),
                        look: z.string().optional(),
                        ...looks,
                    })
                    .strict()
                    .optional(),
            })
            .strict(),
        positional: ["text", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: 'Writes a text: from 0 for 2.5 s, on a dark plate, where it covers no face and no button of an app, when nothing else is said. x and y are its middle and size its height (0.065), all as shares of the picture. { look: "yellow-punch" } gives it a style of captions(). info().texts gives its id for apply([{ op: "setText", … }]).',
        effect: "reversible",
    }),
    defineMethod({
        name: "text.try",
        params: z
            .object({
                text: z.string().min(1).max(200),
                looks: z.array(z.string()).min(1).max(8),
                options: z.object(textShape).strict().optional(),
            })
            .strict(),
        positional: ["text", "looks", "options"],
        result: z.unknown(),
        resultName: "{ path, width, height, atSec, looks, renderSec }",
        doc: 'One text in several styles of captions(), at most 8, side by side in one picture: text.try("HE JUST LEFT", ["yellow-punch", "plate", "film"], { from: 2, to: 5 }). Nothing changes.',
        effect: "read",
    }),
    defineMethod({
        name: "trim",
        params: z.object({ range: z.object({ from: anySecond, to: anySecond }).strict(), options }).strict(),
        positional: ["range", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: "Sets where the clip starts and ends: trim({ from: 2.4 }) keeps the end. It goes back out too, and beyond what is loaded: { from: -3 } loads three more seconds of the recording before the first one, and then every second of the clip moves, which the answer says.",
        effect: "reversible",
    }),
    defineMethod({
        name: "cut",
        params: z.object({ from: second, to: second, options }).strict(),
        positional: ["from", "to", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: "Takes a part out of the middle. The seconds of everything else stay the same.",
        effect: "reversible",
    }),
    defineMethod({
        name: "apply",
        params: z.object({ ops: z.array(z.object({ op: z.string() }).passthrough()).min(1), options }).strict(),
        positional: ["ops", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: "The free door: any operations of the editor as one change. ops() lists them, ops(name) gives the fields of one.",
        effect: "reversible",
    }),
    defineMethod({
        name: "ops",
        params: z.object({ name: z.string().optional() }).strict(),
        positional: ["name"],
        result: z.string(),
        doc: "What apply() can do: every operation in one line, or the fields and an example of one.",
        effect: "read",
    }),
    defineMethod({
        name: "undo",
        params: seen,
        result: z.unknown(),
        resultName: CHANGED,
        doc: "Takes the last change back; again for the one before it.",
        effect: "reversible",
    }),
    defineMethod({
        name: "redo",
        params: seen,
        result: z.unknown(),
        resultName: CHANGED,
        doc: "Does again what undo() took back.",
        effect: "reversible",
    }),
    defineMethod({
        name: "fix",
        params: z.object({ ids, options }).strict(),
        positional: ["ids", "options"],
        result: z.unknown(),
        resultName: CHANGED,
        doc: "Does what one or more findings of the last check() propose.",
        effect: "reversible",
    }),
    defineMethod({
        name: "allow",
        params: z.object({ id: z.string(), why: z.string().min(3) }).strict(),
        positional: ["id", "why"],
        result: z.unknown(),
        resultName: "{ allowed, why }",
        doc: "Says that a finding is meant to be so, with the reason; check() leaves it out from then on.",
        effect: "reversible",
    }),
    defineMethod({
        name: "caption",
        params: z
            .object({
                title: z.string().optional(),
                channel: z.string().optional(),
                platform: z.enum(CLIP_PLATFORMS).optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName: "{ caption, notes }",
        doc: "The text for the post: the title (yours, when you give one; it is kept), who it is with a link, and the tags that the programme of the streamer asks for.",
        effect: "reversible",
    }),
    defineMethod({
        name: "export",
        params: z
            .object({
                to: z.string().optional(),
                name: z.string().optional(),
                title: z.string().optional(),
                channel: z.string().optional(),
                platform: z.enum(CLIP_PLATFORMS).optional(),
                replace: z.boolean().optional(),
                loudness: z.enum(EXPORT_LOUDNESS).optional(),
                audience: z.enum(AUDIENCES).optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName:
            "{ movie, captionFile, caption, seconds, size, renderSec, loudness: { from, to, note? }, lost?, notes, rules? }",
        doc: "Renders the finished clip in 1080x1920 and puts it with its caption as a text file into the folder `to` (a whole path). It comes out as loud as the apps play a post (-14 LUFS), and loudness says from where to where. `lost` is a sentence about parts that the clip's own movie lacks: there it is silent and the picture stands. With a channel it also checks the rules of the streamer's programme. With audience, or with the channel and platform of an account that somebody else watches, a stricter version is made beside the clip's own movie, and the clip does not change. Nothing is posted.",
        effect: "reversible",
    }),
];

/** The methods of one clip, for the REPL and for the MCP tools, which call them by the same names. */
export const clipMethods = [...lookMethods, ...effectsMethods, ...changeMethods];
