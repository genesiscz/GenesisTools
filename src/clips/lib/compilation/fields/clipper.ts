import { clipperOf } from "../../clipper";
import type { NoteField } from "./types";

export const ORDER = 40;

export const ROW: NoteField = {
    id: "clipper",
    title: "Who clipped it",
    read: clipperOf,
};
