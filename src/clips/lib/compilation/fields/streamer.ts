import { streamerName } from "../../clip-name";
import type { NoteField } from "./types";

export const ORDER = 10;

export const ROW: NoteField = {
    id: "streamer",
    title: "Streamer",
    read: ({ streamer }) => (streamer ? streamerName(streamer) : null),
};
