import type { PowerLogEntry, PowerMemory, PowerWaiting } from "@genesiscz/utils/power";
import { clock } from "@genesiscz/utils/power/words";
import pc from "picocolors";
import { gateTitle } from "./gates";

const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" });
const SHORT_DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" });
const INDENT = " ".repeat(7);

/** "31 December, 17:31", or only the time for today. */
export function moment(at: number, now: number): string {
    const day = SHORT_DAY.format(at);
    return day === SHORT_DAY.format(now) ? clock(at) : `${day}, ${clock(at)}`;
}

/** "31 December, 17:31 to 18:01", "17:31 to 18:01" today. */
export function period({ from, to }: { from: number; to: number }, now: number): string {
    const end = SHORT_DAY.format(from) === SHORT_DAY.format(to) ? clock(to) : moment(to, now);
    return `${moment(from, now)} to ${end}`;
}

const titlesOf = (gates: readonly string[]) => [...new Set(gates.map(gateTitle))].join(", ");

/** One line for each reason, so six jobs that wait for the same thing read as one. */
function waitingLines(word: string, waiting: readonly PowerWaiting[]): string[] {
    const byReason = Map.groupBy(waiting, (row) => row.because);
    return [...byReason].map(
        ([because, rows]) =>
            `${INDENT}${pc.yellow(word.padEnd(14))} ${titlesOf(rows.map((row) => row.gate))}${pc.dim(`: ${because}`)}`
    );
}

function entryLines(entry: PowerLogEntry): string[] {
    if (entry.kind === "hold") {
        const what = pc.yellow("did not run".padEnd(14));
        return [`${clock(entry.at)}  ${entry.where}`, `${INDENT}${what} ${entry.gate}${pc.dim(`: ${entry.because}`)}`];
    }

    return [
        `${clock(entry.at)}  ${pc.bold(entry.mac)}`,
        ...(entry.free.length > 0 ? [`${INDENT}${pc.green("may run again".padEnd(14))} ${titlesOf(entry.free)}`] : []),
        ...waitingLines("waits", entry.held),
        ...waitingLines("still waits", entry.still),
    ];
}

/** Only what the log says about these gates; null when it says nothing. */
function about(entry: PowerLogEntry, gates: ReadonlySet<string>): PowerLogEntry | null {
    if (entry.kind === "hold") {
        return gates.has(entry.gate) ? entry : null;
    }

    const free = entry.free.filter((gate) => gates.has(gate));
    const held = entry.held.filter(({ gate }) => gates.has(gate));
    const still = entry.still.filter(({ gate }) => gates.has(gate));
    return free.length + held.length === 0 ? null : { ...entry, free, held, still };
}

export function filterLog(
    entries: readonly PowerLogEntry[],
    by: { gates?: readonly string[]; kind?: PowerLogEntry["kind"] }
): PowerLogEntry[] {
    const gates = by.gates && new Set(by.gates);
    return entries
        .filter((entry) => by.kind === undefined || entry.kind === by.kind)
        .map((entry) => (gates ? about(entry, gates) : entry))
        .filter((entry) => entry !== null);
}

/** Newest first, with a heading for each day. */
export function logLines(entries: readonly PowerLogEntry[]): string[] {
    const days = Map.groupBy([...entries].reverse(), (entry) => DAY.format(entry.at));
    return [...days].flatMap(([day, rows], index) => [
        ...(index > 0 ? [""] : []),
        pc.dim(day),
        ...rows.flatMap(entryLines),
    ]);
}

/** What waits since when, as the last answers say. */
export function waitingNow(memory: PowerMemory, now: number): string[] {
    return Object.entries(memory.gates).flatMap(([gate, { held }]) =>
        held ? [`${gateTitle(gate)}, since ${moment(held.since, now)}: ${held.because}`] : []
    );
}
