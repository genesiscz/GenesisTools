import { formatTimecode } from "@genesiscz/utils/format";

/** A place in a movie as the timeline of the window writes it (`1:01.8`). A length stays in seconds (`1.8 s`). */
export const clockAt = (sec: number): string => formatTimecode(sec, { hours: "auto", tenths: true });
