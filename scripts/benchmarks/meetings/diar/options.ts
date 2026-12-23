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
    /** The digest of the audio the item ran on. An item saved before it was recorded has none and runs again. */
    readonly audioSha256?: string;
}

/**
 * A commit that names the code of a run. `+dirty` names no code: two different edits at one HEAD read the same.
 */
export function namesCode(commit: string): boolean {
    return commit !== "" && !commit.endsWith("+dirty");
}

/** `--resume` keeps a saved item only when it ran under the setup of this run. */
export function sameSetup(saved: ItemSetup, wanted: ItemSetup): boolean {
    return (
        namesCode(wanted.commit) &&
        saved.commit === wanted.commit &&
        saved.diarizer === wanted.diarizer &&
        saved.maxVoices === wanted.maxVoices &&
        saved.audioSha256 === wanted.audioSha256
    );
}

/**
 * Refuses a hypothesis that a score must not read: one that its `run.json` does not hold, one of an unfinished run, or
 * one made from other audio. A folder of an outside tool has neither file, and passes.
 */
export function checkConsumed(input: {
    item: string;
    record?: Partial<ItemSetup>;
    run?: { commit?: string; diarizer?: string; items?: readonly { item: string }[] };
    /** The digest of the audio the item has now. */
    audioSha256: string;
}): void {
    const { item, record, run, audioSha256 } = input;
    if (!run) {
        if (record?.commit !== undefined) {
            throw new Error(`${item}: its run did not finish (no run.json). Run diarize again with --resume.`);
        }

        return;
    }

    const listed = run.items?.some((one) => one.item === item);
    if (!listed || record?.commit !== run.commit || record?.diarizer !== run.diarizer) {
        throw new Error(
            `${item}: its hypothesis is not of the run in run.json. Run diarize into a new --label, or without --limit.`
        );
    }

    if (record?.audioSha256 !== undefined && record.audioSha256 !== audioSha256) {
        throw new Error(`${item}: the audio changed since the run. Run diarize again with --resume.`);
    }
}
