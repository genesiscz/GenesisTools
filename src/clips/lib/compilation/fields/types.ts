import type { Clip } from "../../clip";

/** What a field may know beside the clip. */
export interface FieldFacts {
    /** The place of the entry in the compilation, from 1. */
    number: number;
    /** The language that a date is written in, as "cs". */
    language: string;
}

/** One value that a line of a note can name as "{<id>}". */
export interface NoteField {
    id: string;
    title: string;
    /** It leaves a line that would be too long with it. */
    yields?: boolean;
    /** Null: this clip does not say it. Nothing is guessed here, because the line stands in the video. */
    read(clip: Clip, about: FieldFacts): string | null;
}
