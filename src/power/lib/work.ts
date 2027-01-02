import type { GateInfo } from "@genesiscz/utils/power";
import { matchGates } from "./format";

type Named = { info: Pick<GateInfo, "id" | "family" | "member" | "title"> };

/**
 * The gates with this title in any case ("published notes"), or the background task with this name. One title can stand
 * for several gates: the task, and the job that it starts.
 */
export function workByName<G extends Named>(gates: readonly G[], name: string): G[] {
    const words = name.trim().toLowerCase();
    const titled = gates.filter(({ info }) => info.title.toLowerCase() === words);
    return titled.length > 0 ? titled : gates.filter(({ info }) => info.member === name.trim());
}

/** What a person means: a gate id, a `<family>.*` pattern, a family, or a name. */
export function findWork<G extends Named>(gates: readonly G[], query: string): G[] {
    const byId = matchGates(gates, query);
    return byId.length > 0 ? byId : workByName(gates, query);
}
