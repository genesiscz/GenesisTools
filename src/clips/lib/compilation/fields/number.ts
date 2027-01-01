import type { NoteField } from "./types";

export const ORDER = 60;

export const ROW: NoteField = {
    id: "number",
    title: "Number in the video",
    read: (_clip, { number }) => String(number),
};
