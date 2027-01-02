/**
 * What a person sees: the title of the product, its word after "tools video", and the face of the app that is its window. The code stands in `video/measure`, and
 * the names of the methods start with the same word (`readout_run`).
 */
export const READOUT = { title: "Readout", command: "readout", face: "--readout" } as const;

/** A command line of it, for a sentence that says what to run. */
export const readoutCommand = (...words: string[]): string => ["tools video", READOUT.command, ...words].join(" ");
