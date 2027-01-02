import type { NoteField } from "./types";

export const ORDER = 50;

export const ROW: NoteField = {
    id: "date",
    title: "Day of the stream",
    read: ({ source }, { language }) => {
        const startedAt = source.startedAt ? Date.parse(source.startedAt) : Number.NaN;

        if (Number.isNaN(startedAt)) {
            return null;
        }

        const day = new Intl.DateTimeFormat(language, { day: "numeric", month: "long", year: "numeric" });
        return day.format(new Date(startedAt + source.fromSec * 1000));
    },
};
