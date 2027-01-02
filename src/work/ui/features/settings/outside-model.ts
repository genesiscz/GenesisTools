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

/** The projects of the store, and the one that this name has already: it can be one without an item yet. */
export function projectsToOffer(projects: readonly string[], held: string | undefined): readonly string[] {
    return held === undefined || projects.includes(held) ? projects : [held, ...projects];
}

/** The rows of a read with the one that a write answered with, so the next choice starts from what is saved. */
export function withSavedRow<Row extends { id: string }>(rows: readonly Row[], saved: Row): Row[] {
    return rows.map((row) => (row.id === saved.id ? saved : row));
}

/** What stopped a run, and how to fix it; null when nothing did. */
export function runProblem({ problem, fix }: { problem: string | null; fix: string | null }): string | null {
    return problem === null || fix === null ? problem : `${problem} Fix: ${fix}`;
}

/** The work project with the name of a repository or a meeting project: "acme/shop-web" and "shop-web". */
export function guessProject(name: string, projects: readonly string[]): string | null {
    const last = name.split("/").at(-1)?.toLowerCase();
    return projects.find((project) => project.toLowerCase() === last) ?? null;
}

export function integrationWords(row: IntegrationRow): string {
    if (row.problem !== null) {
        return `It reads nothing now: ${row.problem}`;
    }

    const places = Object.keys(row.scopes).length;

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
};

export function routineWords({ reads, problem, outcome }: Pick<RoutineRow, "reads" | "problem" | "outcome">): string {
    const says = reads.map((read) => {
        const [list = "", only] = read.split(":");
        const words = READ_WORDS[list] ?? read;
        return only === undefined ? words : `what ${only} found and is still open`;
    });
    const told = `It tells ${says.join(", then ")}. An empty list is not told.`;
    const last = problem ?? (outcome === "nothing-to-tell" ? "The last time there was nothing to tell." : null);
    return last === null ? told : `${told} ${last}`;
}
