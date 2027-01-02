import type { Shown } from "@genesiscz/utils/video/measure/prove/trial";
import type { ReadFilm } from "./film-reader";

export interface ProofOptions {
    /** Where made films go; it is emptied after the run. */
    folder: string;
    /** A few people and the first conditions: whether the set still works, and no number to trust. */
    isQuick: boolean;
    /** Runs a pass over a film, or takes what a run before read of the same film. */
    read: ReadFilm;
    signal?: AbortSignal;
    onProgress?: (say: string, share: number) => void;
}

/** Real material that others measured or marked, and gave away. */
export interface Collected {
    say: string;
    page: string;
    licence: string;
    megabytes: number;
    isHere(): boolean;
    fetch(options?: Pick<ProofOptions, "signal" | "onProgress">): Promise<void>;
}

/** One kind of material for some detectors. */
export interface ProofSet {
    id: string;
    /** After the number of people: "voices, measured at the larynx". */
    what: string;
    detectors: readonly string[];
    /** Absent: the material is made here. */
    collected?: Collected;
    shown(options: ProofOptions): Promise<Shown[]>;
}
