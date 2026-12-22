/** What a command does with the items: it shows them, or it writes the same ones as the job. */
export interface JobGate {
    kind: "reads" | "writes";
    /** Its `--json` is a list, whose shape stays; the line on stderr is then the JSON with the job. */
    list?: boolean;
    /** How the job is found when the first argument names no meeting. */
    find?: "any-job" | "polished-file";
}

/**
 * Every command that reads or writes what the engine's job writes. A new one is one row here. No import, so a command
 * without a row loads nothing of the engine.
 */
export const JOB_GATES: Record<string, JobGate> = {
    show: { kind: "reads" },
    items: { kind: "reads", list: true },
    rows: { kind: "reads" },
    transcript: { kind: "reads" },
    summary: { kind: "reads" },
    "speakers stats": { kind: "reads" },
    export: { kind: "reads" },
    overview: { kind: "reads", find: "any-job" },
    "polish build": { kind: "reads", find: "polished-file" },
    suggest: { kind: "writes", list: true },
    finish: { kind: "writes" },
    "voices apply": { kind: "writes" },
    transcribe: { kind: "writes" },
    "items by-channel": { kind: "writes" },
};

/** The gated command paths under these top-level names. */
export function gatedPaths(names: readonly string[]): string[] {
    return Object.keys(JOB_GATES).filter((path) => names.includes(path.split(" ")[0]!));
}
