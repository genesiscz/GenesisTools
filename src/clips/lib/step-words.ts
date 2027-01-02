import { EDIT_OP_NAMES, type EditOp } from "@genesiscz/utils/recording-editor/project";

/**
 * What an operation of the editor is called in the menu. An agent that writes operations gives the step no name of its own,
 * and then a person read "Undo setText". One subject has one name, whether it is new, changed or gone.
 */
const SUBJECTS: Readonly<Record<string, readonly EditOp["op"][]>> = {
    Cut: ["split", "cut", "keep", "trim", "deleteClip", "removeIdle", "cutWords", "cutFillers", "range"],
    "Order of the pieces": ["moveClip"],
    Speed: ["speed", "clipSpeed", "speedUpWaits", "autoSpeed"],
    Zoom: ["zoom", "unzoom", "setZoom", "autoZoom", "motion"],
    Text: ["text", "untext", "setText", "splitText"],
    Mark: ["shape", "unshape", "setShape"],
    "Hidden part": [
        "redact",
        "spotlight",
        "unredact",
        "setRedaction",
        "hidePrivate",
        "hideText",
        "redactionJoins",
        "unhide",
    ],
    Words: ["fixLine", "unfixLine"],
    Captions: ["captions", "captionsStyle"],
    Key: ["key", "unkey", "moveKey"],
    Music: ["music", "ducking"],
    Sound: [
        "volume",
        "mute",
        "audio",
        "denoise",
        "normalize",
        "voiceover",
        "unvoiceover",
        "audioLane",
        "audioMute",
        "audioUnmute",
    ],
    Picture: ["layerAdd", "layer", "layerMove", "layerRemove"],
    Transition: ["transition"],
    Frame: ["frame"],
    Colour: ["look", "grade", "ungrade"],
    Camera: ["camera", "cameraHide", "cameraShow"],
    Cards: ["introCard", "endCard"],
    "Progress bar": ["progress"],
    Marker: ["marker", "unmarker"],
    Copy: ["duplicate"],
    Time: ["retime"],
    "Start again": ["reset"],
};

const SUBJECT = new Map(
    Object.entries(SUBJECTS).flatMap(([name, ops]) => ops.map((op) => [op as string, name] as const))
);
const isOp = (word: string) => EDIT_OP_NAMES.some((op) => op === word);

/** The name of a step for a person. One that is only a list of operations gets their subjects; every other one stays. */
export function stepWords(say: string): string {
    const ops = say.split(", ");

    if (!ops.every(isOp)) {
        return say;
    }

    const [first, ...rest] = new Set(ops.map((op) => SUBJECT.get(op) ?? "Change in the editor"));
    return [first, ...rest.map((name) => name.charAt(0).toLowerCase() + name.slice(1))].join(", ");
}
