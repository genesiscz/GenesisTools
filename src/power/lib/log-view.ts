import { gateInfo, type PowerLogEntry, type PowerMemory, type PowerWaiting } from "@genesiscz/utils/power";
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

const titlesOf = (titles: readonly string[]) => [...new Set(titles)].join(", ");
/** "Typecheck changed projects": a check on code has its title in the catalog, and `gates.ts` names the background work. */
const checkTitle = (gate: string) => gateInfo(gate)?.title ?? gate;

/** One line for each reason, so six jobs that wait for the same thing read as one. */
function waitingLines(word: string, waiting: readonly PowerWaiting[], titleOf = gateTitle): string[] {
    const byReason = Map.groupBy(waiting, (row) => row.because);
    return [...byReason].map(
        ([because, rows]) =>
            `${INDENT}${pc.yellow(word.padEnd(14))} ${titlesOf(rows.map((row) => titleOf(row.gate)))}${pc.dim(`: ${because}`)}`
    );
}

type Change = Extract<PowerLogEntry, { kind: "change" }>;
type Hold = Extract<PowerLogEntry, { kind: "hold" }>;
/** A change, or the checks of one run that were held. */
type LogRow = { at: number; change: Change } | { at: number; holds: Hold[] };

/** Checks of one place that were held this close together belong to one run: a push holds a dozen within a minute. */
const ONE_RUN_MS = 5 * 60_000;

function rowsOf(entries: readonly PowerLogEntry[]): LogRow[] {
    const rows: LogRow[] = [];
    for (const entry of entries) {
        if (entry.kind === "change") {
            rows.push({ at: entry.at, change: entry });
            continue;
        }

        const last = rows.at(-1);
        const before = last && "holds" in last ? last.holds.at(-1) : undefined;
        if (last && "holds" in last && before?.where === entry.where && entry.at - before.at <= ONE_RUN_MS) {
            last.holds.push(entry);
        } else {
            rows.push({ at: entry.at, holds: [entry] });
        }
    }

    return rows;
}

function rowLines(row: LogRow): string[] {
    if ("holds" in row) {
        return [`${clock(row.at)}  ${row.holds[0]?.where}`, ...waitingLines("did not run", row.holds, checkTitle)];
    }

    const entry = row.change;
    return [
        `${clock(entry.at)}  ${pc.bold(entry.mac)}`,
        ...(entry.free.length > 0
            ? [`${INDENT}${pc.green("may run again".padEnd(14))} ${titlesOf(entry.free.map(gateTitle))}`]
            : []),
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
    const days = Map.groupBy(rowsOf(entries).reverse(), (row) => DAY.format(row.at));
    return [...days].flatMap(([day, rows], index) => [
        ...(index > 0 ? [""] : []),
        pc.dim(day),
        ...rows.flatMap(rowLines),
    ]);
}

/** What waits since when, as the last answers say. */
export function waitingNow(memory: PowerMemory, now: number): string[] {
    return Object.entries(memory.gates).flatMap(([gate, { held }]) =>
        held ? [`${gateTitle(gate)}, since ${moment(held.since, now)}: ${held.because}`] : []
    );
}
