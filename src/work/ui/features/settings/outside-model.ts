/** The words and the choices of the integrations and the routines in the settings. */
import type { IntegrationRow } from "@genesiscz/utils/work/integrations/shapes";
import type { RoutineRow } from "@genesiscz/utils/work/routines/shapes";

/** The names a person can choose from: the ones that have a project first, then what a look or the last read met. */
export function namesToChoose(row: Pick<IntegrationRow, "scopes" | "lastRead">, looked: readonly string[]): string[] {
    const named = Object.keys(row.scopes).sort((a, b) => a.localeCompare(b));
    const met = [...new Set([...looked, ...(row.lastRead?.unnamed ?? [])])].filter((name) => !named.includes(name));
    return [...named, ...met.sort((a, b) => a.localeCompare(b))];
}

/** The whole map after one choice; an empty project takes the name out. */
export function withScope(row: Pick<IntegrationRow, "scopes">, name: string, project: string): Record<string, string> {
    const kept = Object.entries(row.scopes)
        .filter(([scope]) => scope !== name)
        .map(([scope, held]) => [scope, held.project]);
    return Object.fromEntries(project === "" ? kept : [...kept, [name, project]]);
}

/** The work project with the name of a repository or a meeting project: "acme/shop-web" and "shop-web". */
export function guessProject(name: string, projects: readonly string[]): string | null {
    const last = name.split("/").at(-1)?.toLowerCase();
    return projects.find((project) => project.toLowerCase() === last) ?? null;
}

export function integrationWords(row: Pick<IntegrationRow, "problem" | "scopes" | "enabled" | "lastRead">): string {
    if (row.problem !== null) {
        return `It reads nothing now: ${row.problem}`;
    }

    const places = Object.keys(row.scopes).length;

    if (places === 0 && row.enabled) {
        return "It is on and reads nothing: no name has a project.";
    }

    if (places === 0) {
        return "Not set up. It reads only the names that you give a project, and it files what it finds in triage.";
    }

    const reads = `It reads ${places} ${places === 1 ? "name" : "names"}`;

    if (!row.enabled) {
        return `${reads} when it is on.`;
    }

    const last = row.lastRead;
    return last === null
        ? `${reads}. No read yet.`
        : `${reads}. The last read filed ${last.made} and knew ${last.known}.`;
}

export const DAYS = [
    { value: "1", label: "Mon" },
    { value: "2", label: "Tue" },
    { value: "3", label: "Wed" },
    { value: "4", label: "Thu" },
    { value: "5", label: "Fri" },
    { value: "6", label: "Sat" },
    { value: "7", label: "Sun" },
];

const READ_WORDS: Readonly<Record<string, string>> = {
    today: "what is due, late or critical",
    "waits-for-me": "what waits for you",
    "waits-for-others": "whom you wait for longer than 3 days",
    found: "what the integrations found and is still open",
    "done-today": "what was done today",
    "last-time": "what is still open from the last meeting of that name",
    untouched: "what the integrations found and you have not touched",
    week: "the days of this week with their items",
};

const UNTOUCHED = /^untouched(?::(\d+))?$/;

/** The reads that wait some days before they name a find, each with its number of days. */
export function untouchedReads(reads: readonly string[]): { read: string; days: number }[] {
    return reads.flatMap((read) => {
        const match = UNTOUCHED.exec(read);
        return match === null ? [] : [{ read, days: Number(match[1] ?? 7) }];
    });
}

/** The reads after one of them got another number of days; two with the same number become one. */
export function withUntouched(reads: readonly string[], changed: string, days: number): string[] {
    return [...new Set(reads.map((read) => (read === changed ? `untouched:${days}` : read)))];
}

export function routineWords({ reads, problem, outcome }: Pick<RoutineRow, "reads" | "problem" | "outcome">): string {
    const says = reads.map((read) => {
        const [list = "", only] = read.split(":");
        const words = READ_WORDS[list] ?? read;
        if (list === "untouched") {
            return `${words} for ${only ?? 7} days`;
        }

        return only === undefined ? words : `what ${only} found and is still open`;
    });
    const told = `It tells ${says.join(", then ")}. An empty list is not told.`;
    const last = problem ?? (outcome === "nothing-to-tell" ? "The last time there was nothing to tell." : null);
    return last === null ? told : `${told} ${last}`;
}
