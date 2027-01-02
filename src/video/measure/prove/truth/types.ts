import type { Sitting } from "@genesiscz/utils/video/measure/prove/truth";
import type { ReadFilm } from "../film-reader";

export interface TruthOptions {
    read: ReadFilm;
    signal?: AbortSignal;
    onProgress?: (say: string, share: number) => void;
}

/** Recordings of people where somebody knows from outside which statements are lies. */
export interface TruthSet {
    id: string;
    what: string;
    /** What a reader must know before the numbers. */
    limits: readonly string[];
    /** What is missing on this Mac and how to get it; null when all is here. */
    missing(): string | null;
    /** Groups of people with a table of their own. Nobody is in two of them. */
    groups: Readonly<Record<string, (person: string) => boolean>>;
    sittings(options: TruthOptions): Promise<Sitting[]>;
    /** Where its tests are saved when they go away with the material; otherwise with all other proofs. */
    testsIn?(): string;
}
