import { clipName, nameOf } from "../../clip-name";
import { firstSentence } from "../first-sentence";
import type { NoteField } from "./types";

export const ORDER = 20;

export const ROW: NoteField = {
    id: "title",
    title: "Title of the clip",
    yields: true,
    // The place in the stream is no title: nobody has named this clip yet.
    read: (clip, { language }) => (clipName(clip).from === "time" ? null : firstSentence(nameOf(clip), language)),
};
