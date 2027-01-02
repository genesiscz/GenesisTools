import { gateInfo, type PowerLogEntry, type PowerMemory, type PowerWaiting } from "@genesiscz/utils/power";
import { clock } from "@genesiscz/utils/power/words";
import pc from "picocolors";
import { gateTitle } from "./gates";

const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" });
const SHORT_DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" });
const DAY_OF_YEAR = new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
});
const SHORT_DAY_OF_YEAR = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric" });
const INDENT = " ".repeat(7);

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
const sameYear = (a: number, b: number) => new Date(a).getFullYear() === new Date(b).getFullYear();

/** "31 December, 17:31" (with the year when it is another one), or only the time for today. */
export function moment(at: number, now: number): string {
    if (sameDay(at, now)) {
        return clock(at);
    }

    return `${(sameYear(at, now) ? SHORT_DAY : SHORT_DAY_OF_YEAR).format(at)}, ${clock(at)}`;
}

/** "31 December, 17:31 to 18:01", "17:31 to 18:01" today. */
export function period({ from, to }: { from: number; to: number }, now: number): string {
    const end = sameDay(from, to) ? clock(to) : moment(to, now);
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

        // The daemon can write a change between two checks of one push, so the run need not be the last row.
        const run = rows.findLast((row) => "holds" in row && row.holds.at(-1)?.where === entry.where);
        const before = run && "holds" in run ? run.holds.at(-1) : undefined;
        if (run && "holds" in run && before && entry.at - before.at <= ONE_RUN_MS) {
            run.holds.push(entry);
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
export function logLines(entries: readonly PowerLogEntry[], now: number): string[] {
    const days = Map.groupBy(rowsOf(entries).reverse(), (row) =>
        (sameYear(row.at, now) ? DAY : DAY_OF_YEAR).format(row.at)
    );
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
