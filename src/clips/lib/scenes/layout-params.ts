import { defineParams } from "../params";

/** The controls that several layouts share. */
export const HEIGHT = defineParams([
    {
        id: "height",
        label: "How high is the face",
        kind: "number",
        min: 0.2,
        max: 0.7,
        step: 0.01,
        unit: "percent",
        default: null,
        main: true,
        part: "seam",
    },
]);
export const ROOM = defineParams([
    {
        id: "room",
        label: "Room around the face",
        kind: "number",
        min: 0.32,
        max: 1,
        step: 0.01,
        unit: "percent",
        default: null,
        main: true,
    },
]);
export const SWAP = defineParams([
    { id: "swap", label: "The other one on top", kind: "switch", default: false, main: true },
]);
/** The size and the place of a small card. */
export const card = (width: number, { min = 0.2, max = 0.8 } = {}) =>
    defineParams([
        {
            id: "width",
            label: "Size of the face",
            kind: "number",
            min,
            max,
            step: 0.01,
            unit: "percent",
            default: width,
            main: true,
            part: "size",
        },
        { id: "place", label: "Place of the face", kind: "place", default: null, main: true },
    ]);
