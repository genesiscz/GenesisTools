import { jsonSchemaOf, typeText } from "@genesiscz/utils/api-descriptor";
import { EDIT_OP_NAMES, type EditOp, editOpSchema } from "@genesiscz/utils/recording-editor/project";

/** What each operation does, for somebody who edits a clip. The ones that only a screen recording needs are left out. */
const ABOUT: Readonly<Record<string, string>> = {
    cut: "takes a part out",
    keep: "plays only this part",
    trim: "moves the start or the end of one played piece (its id is in info().pieces), also back out",
    speed: "plays a part faster or slower (2 = twice as fast); with replayAt it plays once more, before that second",
    split: "cuts a piece in two without taking anything out",
    deleteClip: "takes one played piece out by its id",
    moveClip: "plays one piece at another place, 0 is the first",
    clipSpeed: "the speed of one played piece",
    transition: "how one piece goes over into the next",
    zoom: 'goes closer; target "canvas" zooms the finished picture, focus is where it goes to',
    setZoom: "changes a zoom by its id",
    unzoom: "takes a zoom out",
    key: "a key over time of a text, a layer or a zoom: what it has at that second (place, size, opacity, turn), so that it moves, fades or turns from one key to the next",
    unkey: "takes a key away, or without `at` all of them",
    moveKey: "puts a key at another second",
    text: "writes a text; x and y are its middle, size is a share of the width",
    setText: "changes a text by its id",
    untext: "takes a text out",
    shape: "draws an arrow, a box or a circle on the source picture",
    setShape: "changes a shape by its id",
    unshape: "takes a shape out",
    redact: "hides a part of the source picture: blur, pixelate, black or spotlight",
    setRedaction: "changes a hidden part by its id",
    unredact: "shows a hidden part again",
    retime: "moves or stretches a text, zoom, shape, layer or hidden part by its id",
    splitText: "ends a text where a cut begins and starts its rest after it",
    duplicate: "a copy of a text, zoom, shape or hidden part, right after it",
    layerAdd: 'lays a picture, a video or a part of the movie itself (source "movie" with a crop) over the picture',
    layer: "changes a layer by its id",
    layerMove: "moves a layer up or down",
    layerRemove: "takes a layer out",
    frame: "the shape of the picture and how the movie fills it; layout.focusTrack is the camera path",
    captions: "the plain captions of the editor: on, size, place",
    captionsStyle: "how captions show: whole lines or word by word, and their colour",
    fixLine: "corrects a spoken line by the second it starts at",
    unfixLine: "takes a correction back",
    cutWords: "cuts words out of the clip by what is said",
    cutFillers: "cuts filler words",
    removeIdle: "cuts silent and still stretches",
    volume: "the loudness of the clip's own sound (1 = as it is)",
    normalize: "brings the sound to an even loudness (-14 is what the platforms use)",
    denoise: "takes noise out of the sound",
    music: "music under the clip",
    ducking: "how far the music goes down under speech",
    voiceover: "plays a sound file at a second",
    unvoiceover: "takes a sound out",
    audioMute: "mutes a part of a sound lane",
    audioUnmute: "lets it sound again",
    progress: "a bar that shows how much has played",
    introCard: "a title card before the clip",
    endCard: "a card after the clip",
    marker: "marks a second for yourself",
    unmarker: "takes a mark away",
    reset: "forgets the whole edit",
};

const EXAMPLES: Readonly<Record<string, string>> = {
    cut: '{ op: "cut", from: 4.2, to: 6 }',
    splitText: '{ op: "splitText", id: "t1", at: 4.2, resume: 6 }',
    speed: '{ op: "speed", from: 10, to: 12, factor: 0.5 }',
    zoom: '{ op: "zoom", from: 8, to: 9.5, scale: 1.4, focus: { x: 0.5, y: 0.25 }, target: "canvas" }',
    key: '{ op: "key", id: "l1", at: 0, opacity: 0 }, { op: "key", id: "l1", at: 1, opacity: 1, turn: 10 }',
    text: '{ op: "text", from: 0, to: 2.5, text: "He did not see it", x: 0.44, y: 0.2, size: 0.07, style: "plain" }',
    redact: '{ op: "redact", from: 0, to: 5, rect: { x: 0, y: 0, width: 0.3, height: 0.1 }, style: "blur" }',
    music: '{ op: "music", file: "/abs/path/music.m4a", volume: 0.2 }',
    normalize: '{ op: "normalize", targetLufs: -14 }',
};

const variants = new Map(editOpSchema.options.map((option) => [option.shape.op.value as string, option]));

/** Names that somebody may have meant: "removeText" is no operation, and "untext" takes a text out. */
function nearTo(name: string): string[] {
    const words = name
        .split(/(?=[A-Z])|[^a-zA-Z]+/u)
        .map((word) => word.toLowerCase())
        .filter((word) => word.length >= 4);
    return EDIT_OP_NAMES.filter((op) => {
        const about = `${op} ${ABOUT[op] ?? ""}`.toLowerCase();
        return op.toLowerCase().includes(name.toLowerCase()) || words.some((word) => about.includes(word));
    }).slice(0, 8);
}

/** An operation as somebody wrote it, before anybody checked its name and its fields. */
export type LooseOp = { op: string; [field: string]: unknown };

/** The operations as the editor takes them; a wrong one is answered with the right one and not with the whole list. */
export function checkedOps(ops: readonly LooseOp[]): EditOp[] {
    return ops.map((op) => {
        const parsed = variants.has(op.op) ? editOpSchema.safeParse(op) : null;

        if (parsed?.success) {
            return parsed.data;
        }

        const problems = parsed?.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
        throw new Error(problems ? `${op.op}: ${problems}\n${opsHelp(op.op)}` : opsHelp(op.op));
    });
}

/** The operations of the editor in one line each, or one of them with its type and an example. */
export function opsHelp(name?: string): string {
    if (name === undefined) {
        const others = EDIT_OP_NAMES.filter((op) => !ABOUT[op]);
        return [
            "Times are seconds of the clip, places and sizes are shares of the picture (0 to 1).",
            ...Object.entries(ABOUT).map(([op, about]) => `${op.padEnd(14)}${about}`),
            `Others, mostly for screen recordings: ${others.join(", ")}.`,
            'ops("text") gives the fields of one.',
        ].join("\n");
    }

    const variant = variants.get(name);

    if (!variant) {
        const near = nearTo(name).map((op) => (ABOUT[op] ? `${op} (${ABOUT[op]})` : op));
        throw new Error(
            `No operation "${name}". ${near.length > 0 ? `Near it: ${near.join("; ")}` : "ops() lists them all"}`
        );
    }

    return [
        `${name}: ${ABOUT[name] ?? "for screen recordings"}`,
        typeText(jsonSchemaOf(variant)),
        ...(EXAMPLES[name] ? [`Example: ${EXAMPLES[name]}`] : []),
    ].join("\n");
}

/** Names in the table that the editor does not know any more; a test keeps this empty. */
export const unknownOps = () => [...Object.keys(ABOUT), ...Object.keys(EXAMPLES)].filter((op) => !variants.has(op));
