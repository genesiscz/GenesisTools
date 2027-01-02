/** The words and the choices of the integrations and the routines in the settings. */
import { formatDate } from "@app/work/ui/lib/dates";
import type { IntakeRunResult, IntegrationRow, Reader, ReaderOption } from "@genesiscz/utils/work/integrations/shapes";
import type { RoutineRow, RoutineTarget } from "@genesiscz/utils/work/routines/shapes";

type IntakeReport = IntakeRunResult["reports"][number];

/** The names a person can choose from: the ones that have a project first, then what a look or the last read met. */
export function namesToChoose(row: Pick<IntegrationRow, "scopes" | "lastRead">, looked: readonly string[]): string[] {
    const named = Object.keys(row.scopes).sort((a, b) => a.localeCompare(b));
    const met = [...new Set([...looked, ...(row.lastRead?.unnamed ?? [])])].filter((name) => !named.includes(name));
    return [...named, ...met.sort((a, b) => a.localeCompare(b))];
}

/** The names with these letters, whatever their case and accents. */
export function namesWith(names: readonly string[], letters: string): string[] {
    const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
    return names.filter((name) => plain(name).includes(plain(letters)));
}

/** One value for a choice list. The order of the keys is fixed, so the same reader has the same value. */
export function readerKey(reader: Reader): string {
    const paid = "paid" in reader && reader.paid === true ? "paid" : "";
    const which =
        reader.by === "account"
            ? `${reader.account ?? ""} ${reader.model ?? ""}`
            : reader.by === "proxy"
              ? reader.model
              : "";
    return [reader.by, which.trim(), paid].join("|");
}

const COSTS = [
    { costs: "nothing", title: "Costs nothing" },
    { costs: "plan", title: "In a subscription that you have" },
    { costs: "money", title: "Costs money for each call" },
] as const;

/** The choices by what they cost, the free ones first. The present one stays in the list when it is not offered now. */
export function readerGroups(
    options: readonly ReaderOption[],
    now: Reader
): { title: string; options: ReaderOption[] }[] {
    const offered = options.some(({ reader }) => readerKey(reader) === readerKey(now));
    const held: ReaderOption = {
        reader: now,
        title:
            now.by === "off"
                ? "No model"
                : now.by === "account" && now.account === undefined
                  ? "Ask me which subscription"
                  : readerName(now),
        costs: "paid" in now && now.paid === true ? "money" : now.by === "off" ? "nothing" : "plan",
        note: null,
    };
    const all = offered ? options : [held, ...options];
    return COSTS.map(({ costs, title }) => ({ title, options: all.filter((one) => one.costs === costs) })).filter(
        (group) => group.options.length > 0
    );
}

function readerName(reader: Reader): string {
    switch (reader.by) {
        case "off":
            return "No model";
        case "account":
            return [reader.account, reader.model].filter(Boolean).join(", ");
        case "proxy":
            return reader.model;
        case "jev":
            return "Jev";
    }
}

/** What a model does here and what it gets, before the owner chooses one or names a place. */
export function readerWords({ reader, does, callsPerDay, today }: NonNullable<IntegrationRow["ai"]>): string {
    if (reader.by === "off") {
        return `No model reads anything. One that you choose ${does}.`;
    }

    const asks = reader.by === "account" && reader.account === undefined;
    return [
        `A cloud model ${does}. It reads only the names that you choose here, also what other people wrote there.`,
        ...("paid" in reader && reader.paid ? ["Each call costs money."] : []),
        ...(asks ? ["Before the first read, a window asks which of your subscriptions it may use."] : []),
        `At most ${callsPerDay} calls a day, ${today} today.`,
    ].join(" ");
}

/** The projects of the store, and the one that this name has already: it can be one without an item yet. */
export function projectsToOffer(projects: readonly string[], held: string | undefined): readonly string[] {
    return held === undefined || projects.includes(held) ? projects : [held, ...projects];
}

/** What a look found. It asks no model, so for the lines that one would read it says only how many there are. */
export function lookWords({ preview, counts }: Pick<IntakeReport, "preview" | "counts">): string {
    const unread = counts["no-judge"] ?? 0;
    const only = counts["no-reader"] ?? 0;
    const files = preview.length === 0 ? null : `A read now would file ${preview.length}`;

    if (only > 0) {
        const lines = `Only a model can judge ${only} ${only === 1 ? "line" : "lines"}, and you chose none.`;
        return files === null ? lines : `${lines} ${files} without one:`;
    }

    if (unread > 0) {
        const lines = `A model would read ${unread} ${unread === 1 ? "line" : "lines"}. A look asks no model, so it does not know what they would file.`;
        return files === null ? lines : `${lines} ${files} without it:`;
    }

    return files === null ? "A read now would file nothing from the names that have a project." : `${files}:`;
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

    // One or two names say more than their number.
    const reads = `It reads ${places > 2 ? `${places} names` : Object.keys(row.scopes).sort().join(" and ")}`;

    if (!row.enabled) {
        return `${reads} when it is on.`;
    }

    const last = row.lastRead;

    if (last === null) {
        return `${reads}. No read yet.`;
    }

    const filed =
        last.made === 0 ? "found nothing new" : `filed ${last.made} new ${last.made === 1 ? "item" : "items"}`;
    const when = last.at === "" ? "" : ` (${formatDate(last.at, "dayTime")})`;
    return `${reads}. The last read${when} ${filed}.${last.behind ? " It is still at the older ones." : ""}`;
}

interface SettingSwitch {
    /** The key in the settings of the integration. */
    key: string;
    label: string;
    detail: string;
    /** Added while no model reads the integration, when the setting does less then. */
    noModel?: string;
}

/** The settings of an integration that a person turns on and off, by its id. A new one is a row here. */
const SWITCHES: Readonly<Record<string, readonly SettingSwitch[]>> = {
    mail: [
        { key: "startMail", label: "Start Mail when it is closed", detail: "It opens behind your windows." },
        {
            key: "sent",
            label: "Read the mails that I sent too",
            detail: "For what you promised and for answers that you wait for. It reads from the day when you turn it on.",
            noModel: "No model reads Mail now, so sent mails are only counted.",
        },
    ],
};

export function switchWords(id: string): string[] {
    return (SWITCHES[id] ?? []).map(({ label }) => label);
}

/** The switches of one row as they stand now. `off` says why one cannot be changed. */
export function switchesOf({ id, label, project, settings, ai }: IntegrationRow) {
    // A setup without a project holds nothing yet, so there is nowhere to keep a choice.
    const off = project === null ? `Set up ${label} first: give at least one name a project.` : null;

    return (SWITCHES[id] ?? []).map(({ key, label: name, detail, noModel }) => ({
        key,
        label: name,
        detail: noModel !== undefined && ai?.reader.by === "off" ? `${detail} ${noModel}` : detail,
        checked: settings[key] === true,
        off,
    }));
}

/** The write of one switch. The settings that it does not name stay. */
export const switchChange = (key: string, on: boolean) => ({ settings: { [key]: on } });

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

export const TARGET_LABEL: Record<RoutineTarget, string> = {
    inbox: "Widget inbox",
    note: "Vault note",
    system: "Banner",
    phone: "Phone",
    telegram: "Telegram",
    say: "Voice",
};

/** The days in words: "Every day", "Monday to Friday", "Mon, Wed". */
function daysWords(days: readonly number[] | null): string {
    const sorted = [...new Set(days ?? [])].sort((a, b) => a - b);

    if (days === null || sorted.length === DAYS.length) {
        return "Every day";
    }

    return sorted.join() === "1,2,3,4,5"
        ? "Monday to Friday"
        : DAYS.filter(({ value }) => sorted.includes(Number(value)))
              .map(({ label }) => label)
              .join(", ");
}

/** The line of a routine: when it is told and where, and what went wrong the last time. */
export function routineLine(row: Pick<RoutineRow, "at" | "days" | "minutesBefore" | "deliver" | "problem">): string {
    const when =
        row.at !== null
            ? `${daysWords(row.days)} at ${row.at}`
            : row.minutesBefore !== null
              ? `${row.minutesBefore} minutes before a meeting`
              : null;
    const line = [when, row.deliver.map((target) => TARGET_LABEL[target]).join(", ")].filter(Boolean).join(" · ");
    return row.problem === null ? line : `${line}. ${row.problem}`;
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
