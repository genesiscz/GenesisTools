import type { ParamValues } from "../../params";

/** A ready mix of a sound, letters and a picture. The values are the ones of the effect "bleep". */
export interface MixSet {
    id: string;
    title: string;
    /** One sentence for a person. */
    about: string;
    values: ParamValues;
}
