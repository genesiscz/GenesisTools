import { parseNonNegativeInt, parseNonNegativeNumber, parsePositiveInt } from "@genesiscz/utils/cli/parse";

/**
 * The number options of `run.ts`, checked before anything is read or written: `Number("abc")` is NaN, which selects no
 * item, starts no worker and drops the collar without a word.
 */
export function runNumbers(values: { limit?: string; jobs: string; collar: string; "max-voices"?: string }): {
    limit?: number;
    jobs: number;
    collar: number;
    maxVoices?: number;
} {
    const maxVoices = values["max-voices"];
    return {
        ...(values.limit === undefined ? {} : { limit: parseNonNegativeInt(values.limit, "--limit") }),
        jobs: parsePositiveInt("--jobs")(values.jobs),
        collar: parseNonNegativeNumber(values.collar, "--collar"),
        ...(maxVoices === undefined ? {} : { maxVoices: parsePositiveInt("--max-voices")(maxVoices) }),
    };
}

/** What decides the result of one item besides its audio. */
export interface ItemSetup {
    readonly commit: string;
    readonly diarizer: string;
    /** The roster bound the item runs under; absent without one. */
    readonly maxVoices?: number;
}

/** `--resume` keeps a saved item only when it ran under the setup of this run. */
export function sameSetup(saved: ItemSetup, wanted: ItemSetup): boolean {
    return saved.commit === wanted.commit && saved.diarizer === wanted.diarizer && saved.maxVoices === wanted.maxVoices;
}
