/**
 * The tables that the native Work screen's Swift mirror is checked against (round 4 of the native screen): the label
 * looks, the time verdicts, the date words and the web settings the native screen follows. Every answer comes from the
 * web's own functions; the cases below are inputs only, so nobody types an expected value. The dates are read in one
 * time zone with summer time (TABLE_TIME_ZONE, named in each file), so a day boundary and a clock change both count.
 *
 *   bun src/work/ui/lib/__fixtures__/make.ts           writes the files
 *   bun src/work/ui/lib/__fixtures__/make.ts --check   exits 1 when a file differs from what the code answers now
 *
 * foundation.test.ts compares the files with the code too, and GenesisKit's WorkLooksTests reads the same files.
 */
import { join } from "node:path";
import { activityDay, activityMoment, cellAge, cellDay, formatDate, shortDay } from "@app/work/ui/lib/dates";
import {
    LABEL_COLORS,
    LABEL_GLYPHS,
    LABEL_ICON_MARKS,
    type LabelFill,
    type LabelKind,
    labelLetters,
    labelWords,
    parseLabelsDoc,
    resolveLabelStyle,
    setKnownProjects,
} from "@app/work/ui/lib/labels";
import { parseSettingsDoc, settingsFor } from "@app/work/ui/lib/settings";
import {
    readsRelative,
    STATE_STALE_DAYS,
    TIME_DEFAULTS,
    TIME_TEXTS,
    type TimeKind,
    type TimeOptions,
    timeMark,
    timeText,
    timeTip,
    timeVerdict,
} from "@app/work/ui/lib/time-tone";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { ITEM_TYPES, type ItemState, SEVERITIES } from "@genesiscz/utils/work/model/vocab";

/** The zone every date of the tables is read in: it has summer time, so a 23-hour day is among the cases. */
export const TABLE_TIME_ZONE = "Europe/Prague";

export const TABLE_FILES = {
    labels: "label-looks.json",
    times: "time-verdicts.json",
    dates: "date-words.json",
    settings: "web-settings.json",
} as const;

type TableName = keyof typeof TABLE_FILES;

/** Runs `make` with the local time zone of the tables, and puts the process's zone back after it. */
function inTableZone<T>(make: () => T): T {
    const before = process.env.TZ;
    process.env.TZ = TABLE_TIME_ZONE;

    try {
        return make();
    } finally {
        if (before === undefined) {
            delete process.env.TZ;
        } else {
            process.env.TZ = before;
        }
    }
}

function local(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): Date {
    return new Date(year, month - 1, day, hour, minute, second);
}

function dayKey(date: Date): string {
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function daysAfter(date: Date, days: number): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, date.getHours(), date.getMinutes());
}

// MARK: labels

interface LabelCase {
    name: string;
    /** The stored "web.labels" document as the server keeps it; null when nothing is saved. */
    doc: unknown;
    projects: string[];
    fill: LabelFill;
    /** Values beyond the vocabulary and the projects: a value nobody listed, an unknown type. */
    extra?: Partial<Record<LabelKind, string[]>>;
}

const LABEL_CASES: LabelCase[] = [
    { name: "nothing saved, no projects", doc: null, projects: [], fill: "soft" },
    {
        name: "saved looks win field by field",
        doc: {
            v: 1,
            kinds: {
                type: { bug: { color: "chart-3", fill: "solid" }, idea: { icon: "star" } },
                severity: { low: { icon: "zap", color: "mix-2" } },
                project: { "atlas-web": { color: "chart-4", icon: "rocket" } },
            },
        },
        projects: ["atlas-web", "infra"],
        fill: "outline",
    },
    {
        name: "four projects against three free colours",
        doc: { v: 1, kinds: { type: {}, severity: {}, project: {} } },
        projects: ["atlas-web", "atlas-api", "infra", "beacon"],
        fill: "plain",
    },
    {
        name: "a project colour a person gave to a type (Z-03)",
        doc: { v: 1, kinds: { type: { bug: { color: "chart-3" } }, severity: {}, project: {} } },
        projects: ["infra", "atlas-web", "atlas-api"],
        fill: "solid",
    },
    {
        name: "a tone that paints like a project colour counts as that colour",
        doc: { v: 1, kinds: { type: {}, severity: { high: { color: "success" } }, project: {} } },
        projects: ["infra", "atlas-web", "atlas-api", "comet", "delta-ops"],
        fill: "soft",
    },
    {
        name: "every project colour worn by a type, so the projects take all three again",
        doc: {
            v: 1,
            kinds: {
                type: { bug: { color: "chart-3" }, task: { color: "mix-1" }, epic: { color: "mix-2" } },
                severity: {},
                project: {},
            },
        },
        projects: ["infra", "atlas-web"],
        fill: "soft",
    },
    {
        name: "a stored document read field by field",
        doc: {
            v: 1,
            kinds: {
                type: { bug: { color: "#ff0000", icon: "bug", fill: "glow" }, idea: { color: "chart-2" }, task: "x" },
                project: { "atlas-web": { icon: "letters", fill: "outline" }, ember: { icon: "dot" } },
                state: { done: { color: "success" } },
            },
        },
        projects: ["atlas-web", "ember"],
        fill: "soft",
    },
    {
        name: "a bare kinds map of an older build",
        doc: { severity: { low: { icon: "zap" } }, type: { chore: { color: "warn", icon: "none" } } },
        projects: ["GenesisTools"],
        fill: "soft",
        extra: { type: ["chore"] },
    },
    {
        name: "names with case, outer spaces and letters beyond ASCII",
        doc: "broken",
        projects: [" Atlas-Web ", "Údržba", "fjord-app", "GenesisTools", "harbor_2026"],
        fill: "soft",
        extra: { project: ["atlas-web", "a project nobody listed", "ŽlutýKůň", "---"] },
    },
];

/** Values beyond the vocabulary that every case also resolves: a type and a severity this build does not know. */
const UNKNOWN_VALUES: Record<LabelKind, string[]> = { type: ["release-note"], severity: ["urgent"], project: [] };

function labelTable() {
    const cases = LABEL_CASES.map((entry) => {
        const doc = parseLabelsDoc(entry.doc);
        setKnownProjects(entry.projects, doc);
        const values: Record<LabelKind, string[]> = {
            type: [...ITEM_TYPES, ...UNKNOWN_VALUES.type, ...(entry.extra?.type ?? [])],
            severity: [...SEVERITIES, ...UNKNOWN_VALUES.severity, ...(entry.extra?.severity ?? [])],
            project: [...entry.projects, ...(entry.extra?.project ?? [])],
        };
        const looks = (["type", "severity", "project"] as const).flatMap((kind) =>
            values[kind].map((value) => ({
                kind,
                value,
                ...resolveLabelStyle(doc, kind, value, entry.fill),
                words: labelWords(kind, value),
                letters: labelLetters(value),
            }))
        );
        return { name: entry.name, doc: entry.doc, projects: entry.projects, fill: entry.fill, looks };
    });
    setKnownProjects([]);

    return {
        v: 1,
        colors: LABEL_COLORS.map((color) => color.id),
        icons: [...LABEL_GLYPHS.map((glyph) => glyph.id), ...LABEL_ICON_MARKS.map((mark) => mark.id)],
        cases,
    };
}

// MARK: time verdicts

interface TimeCase {
    kind: TimeKind;
    at: string;
    state: ItemState;
    now: Date;
    options?: Partial<TimeOptions>;
    stateDays?: Partial<Record<string, number>>;
}

function timeCases(): TimeCase[] {
    // Tuesday 2026-12-08, 21:00 local.
    const now = local(2026, 12, 8, 21, 0);
    const day = (offset: number) => dayKey(daysAfter(now, offset));
    const ago = (days: number) => daysAfter(now, -days).toISOString();
    const cases: TimeCase[] = [];

    for (const offset of [-10, -1, 0, 1, 3, 4, 60, 200]) {
        cases.push({ kind: "due", at: day(offset), state: "open", now });
    }

    cases.push(
        { kind: "due", at: day(-1), state: "done", now },
        { kind: "due", at: day(-1), state: "dropped", now },
        { kind: "due", at: day(-1), state: "open", now, options: { tones: false } },
        { kind: "due", at: day(-1), state: "done", now, options: { tones: false } },
        { kind: "due", at: day(5), state: "open", now, options: { soonDays: 5 } },
        { kind: "due", at: day(6), state: "open", now, options: { soonDays: 5 } },
        { kind: "due", at: day(2), state: "fixed", now },
        { kind: "due", at: day(-3), state: "reopened", now },
        { kind: "start", at: day(-1), state: "open", now },
        { kind: "start", at: day(-1), state: "spotted", now },
        { kind: "start", at: day(0), state: "open", now },
        { kind: "start", at: day(1), state: "open", now },
        { kind: "start", at: day(-1), state: "active", now },
        { kind: "start", at: day(-5), state: "fixed", now },
        { kind: "start", at: day(-5), state: "dropped", now },
        { kind: "snoozedUntil", at: day(0), state: "open", now },
        { kind: "snoozedUntil", at: "2026-12-08T09:00", state: "open", now },
        { kind: "snoozedUntil", at: day(1), state: "open", now },
        { kind: "snoozedUntil", at: day(-2), state: "open", now },
        { kind: "updated", at: ago(13), state: "open", now },
        { kind: "updated", at: ago(14), state: "open", now },
        { kind: "updated", at: ago(15), state: "open", now },
        { kind: "updated", at: ago(30), state: "done", now },
        { kind: "updated", at: ago(8), state: "active", now, options: { staleDays: 7 } },
        { kind: "waitingSince", at: ago(15), state: "open", now },
        { kind: "waitingSince", at: ago(15), state: "fixed", now },
        { kind: "waitingSince", at: ago(3), state: "open", now },
        { kind: "stateSince", at: ago(3), state: "active", now },
        { kind: "stateSince", at: ago(4), state: "active", now },
        { kind: "stateSince", at: ago(8), state: "fixed", now },
        { kind: "stateSince", at: ago(3), state: "reopened", now },
        { kind: "stateSince", at: ago(40), state: "open", now },
        { kind: "stateSince", at: ago(40), state: "done", now },
        { kind: "stateSince", at: ago(2), state: "active", now, stateDays: { active: 1 } },
        { kind: "stateSince", at: ago(2), state: "active", now, stateDays: { active: 5 } },
        { kind: "created", at: ago(300), state: "open", now },
        { kind: "closed", at: ago(1), state: "done", now },
        { kind: "due", at: "not a date", state: "open", now },
        { kind: "updated", at: "not a date", state: "open", now }
    );

    // Moments of today, by every text setting: minutes and hours ago, a minute ahead, a whole timestamp with an offset.
    const moments = [
        local(2026, 12, 8, 20, 55).toISOString(),
        local(2026, 12, 8, 21, 40).toISOString(),
        local(2026, 12, 8, 9, 0).toISOString(),
        local(2026, 12, 8, 20, 59, 50).toISOString(),
        "2026-12-08T19:55:00+01:00",
        "2026-12-08T18:00:00Z",
        ago(2),
        ago(20),
    ];
    const days = [day(3), day(-2), "2027-01-15", "2028-03-01", "2025-01-15"];

    for (const text of TIME_TEXTS) {
        for (const at of moments) {
            cases.push({ kind: "updated", at, state: "open", now, options: { text } });
        }

        for (const at of days) {
            cases.push({ kind: "due", at, state: "open", now, options: { text } });
        }
    }

    // Across New Year: a due day three days ahead in January, and one further out.
    const newYear = local(2026, 12, 30, 10, 0);
    cases.push(
        { kind: "due", at: "2027-01-02", state: "open", now: newYear },
        { kind: "due", at: "2027-01-15", state: "open", now: newYear },
        { kind: "start", at: "2026-12-29", state: "open", now: newYear }
    );

    // Across the change to summer time (2026-03-29 has 23 hours here).
    const spring = local(2026, 3, 30, 9, 0);
    cases.push(
        { kind: "due", at: "2026-03-27", state: "open", now: spring },
        { kind: "due", at: "2026-03-29", state: "open", now: spring },
        { kind: "updated", at: local(2026, 3, 29, 1, 30).toISOString(), state: "open", now: spring },
        { kind: "updated", at: local(2026, 3, 15, 9, 0).toISOString(), state: "open", now: spring }
    );

    return cases;
}

function timeTable() {
    const cases = timeCases().map((entry) => {
        const options: TimeOptions = { ...TIME_DEFAULTS, ...entry.options };
        const verdict = timeVerdict({
            kind: entry.kind,
            at: entry.at,
            state: entry.state,
            options,
            stateDays: entry.stateDays ?? STATE_STALE_DAYS,
            now: entry.now,
        });
        // What TimeCell draws: the cell's text, the row's text with the short words beside a toned date, the tooltip.
        const rowMark = !readsRelative({ kind: entry.kind, text: options.text, room: "row" })
            ? timeMark({ at: entry.at, verdict, now: entry.now })
            : undefined;

        return {
            kind: entry.kind,
            at: entry.at,
            state: entry.state,
            now: entry.now.toISOString(),
            options,
            ...(entry.stateDays === undefined ? {} : { stateDays: entry.stateDays }),
            status: verdict.status,
            tone: verdict.tone ?? null,
            words: verdict.words ?? null,
            cell: timeText({ kind: entry.kind, at: entry.at, text: options.text, room: "cell", now: entry.now }),
            row: timeText({ kind: entry.kind, at: entry.at, text: options.text, room: "row", now: entry.now }),
            rowMark: rowMark ?? null,
            tip: timeTip({ kind: entry.kind, at: entry.at, verdict, now: entry.now }),
        };
    });

    return { v: 1, timeZone: TABLE_TIME_ZONE, cases };
}

// MARK: date words

/**
 * The heading the activity feed gives a day: "Today", "Yesterday" or the day's long name, as the shared Timeline
 * makes it (src/utils/ui/arc/timeline/timeline.tsx, `groups`: en-GB, weekday long, day and month long, and "Yesterday"
 * for the day of now minus 24 hours), then the short day beside it (activityDay).
 */
function dayHeading(time: number, now: Date): string {
    const key = (value: number) => dayKey(new Date(value));
    const heading = new Intl.DateTimeFormat("en-GB", { weekday: "long", month: "long", day: "numeric" });
    const label =
        key(time) === key(now.getTime())
            ? "Today"
            : key(time) === key(now.getTime() - 86_400_000)
              ? "Yesterday"
              : heading.format(new Date(time));
    return activityDay(label, time, now);
}

function clock(time: number): string {
    const date = new Date(time);
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Each style of the table and the function of the web that answers it. */
const DATE_STYLES: Record<string, (at: string, now: Date) => string> = {
    day: (at, now) => formatDate(at, "day", now),
    dayTime: (at, now) => formatDate(at, "dayTime", now),
    relative: (at, now) => formatDate(at, "relative", now),
    cellDay: (at, now) => cellDay(at, now),
    cellAge: (at, now) => cellAge(at, now),
};

/** Styles that take a moment (an ISO timestamp): the activity's times, its headings and a clock. */
const MOMENT_STYLES: Record<string, (time: number, now: Date) => string> = {
    shortDay: (time, now) => shortDay(new Date(time), now),
    clock: (time) => clock(time),
    heading: (time, now) => dayHeading(time, now),
    "history:dayTime": (time, now) => activityMoment(time, "dayTime", now, true),
    "history:time": (time, now) => activityMoment(time, "time", now, true),
    "history:time:alone": (time, now) => activityMoment(time, "time", now, false),
    "history:relative": (time, now) => activityMoment(time, "relative", now, true),
};

function dateTable() {
    // Tuesday 2026-12-08, 21:00 local, and a quarter past midnight of the day after.
    const evening = local(2026, 12, 8, 21, 0);
    const midnight = local(2026, 12, 9, 0, 15);
    const springNow = local(2026, 3, 30, 9, 0);
    const dayInputs = [
        "2026-12-18",
        "2025-12-18",
        "2026-12-07",
        "2026-12-08",
        "2026-12-09",
        "2026-12-11",
        "2026-12-22",
        "2026-12-23",
        "2026-11-24",
        "2026-11-20",
        "2027-01-15",
        "2028-03-01",
        "2025-01-15",
        "not a date",
    ];
    const momentInputs = (now: Date) => [
        new Date(now.getTime() - 5 * 60_000).toISOString(),
        new Date(now.getTime() + 40 * 60_000).toISOString(),
        new Date(now.getTime() - 10_000).toISOString(),
        new Date(now.getTime() - 12.5 * 3_600_000).toISOString(),
        new Date(now.getTime() - 11 * 3_600_000).toISOString(),
        local(2026, 12, 8, 20, 26).toISOString(),
        local(2026, 12, 7, 23, 30).toISOString(),
        local(2026, 12, 9, 17, 48).toISOString(),
        local(2026, 12, 1, 14, 5).toISOString(),
        local(2026, 11, 2, 8, 0).toISOString(),
        local(2025, 10, 23, 8, 5).toISOString(),
        "2026-12-08T09:00",
        "2026-12-08T19:55:00+01:00",
    ];
    const cases: { at: string; now: string; style: string; text: string }[] = [];

    for (const now of [evening, midnight, springNow]) {
        for (const at of [...dayInputs, ...momentInputs(now)]) {
            for (const [style, make] of Object.entries(DATE_STYLES)) {
                cases.push({ at, now: now.toISOString(), style, text: make(at, now) });
            }
        }

        for (const at of momentInputs(now)) {
            for (const [style, make] of Object.entries(MOMENT_STYLES)) {
                cases.push({ at, now: now.toISOString(), style, text: make(Date.parse(at), now) });
            }
        }
    }

    return { v: 1, timeZone: TABLE_TIME_ZONE, cases };
}

// MARK: web settings

const SETTINGS_CASES: { name: string; doc: unknown; project?: string }[] = [
    { name: "nothing saved", doc: null },
    { name: "an empty document", doc: {} },
    { name: "not a document", doc: "broken" },
    { name: "the flat settings of an older build", doc: { time: { tones: false }, activityTime: "time" } },
    {
        name: "every key the native screen follows",
        doc: {
            v: 1,
            global: {
                time: { text: "relative", tones: true, soonDays: 5, staleDays: 7 },
                labels: { fill: "solid" },
                activityTime: "relative",
                staleDays: { active: 4, fixed: 9, reopened: 1 },
            },
            projects: {},
        },
    },
    {
        name: "values the web refuses fall back one by one",
        doc: {
            v: 1,
            global: {
                time: { text: "sideways", tones: "yes", soonDays: 0, staleDays: 2.5 },
                labels: "solid",
                activityTime: 3,
                staleDays: { active: 400, fixed: "7", reopened: 3 },
            },
        },
    },
    {
        name: "numbers and switches of the wrong type",
        doc: {
            global: { time: { text: "absolute", tones: 0, soonDays: "5", staleDays: 366 }, labels: { fill: null } },
        },
    },
    {
        name: "the calm severity colours",
        doc: { global: { labels: { fill: "solid", severityColors: "calm" } } },
    },
    { name: "severity colours nobody knows", doc: { global: { labels: { severityColors: "loud" } } } },
    { name: "keys that are null", doc: { global: { time: null, labels: {}, staleDays: null, activityTime: null } } },
    ...["atlas-web", "beacon", "nobody"].map((project) => ({
        name: `a project's own settings over the global ones (${project})`,
        project,
        doc: {
            v: 1,
            global: { time: { tones: false, soonDays: 2 }, labels: { fill: "outline" } },
            projects: {
                "atlas-web": { activityTime: "time" },
                beacon: { time: { soonDays: 9 }, labels: "plain", staleDays: { active: 1 } },
                nobody: "broken",
            },
        },
    })),
];

function settingsTable() {
    const cases = SETTINGS_CASES.map((entry) => {
        const settings = settingsFor(parseSettingsDoc(entry.doc), entry.project);
        return {
            name: entry.name,
            doc: entry.doc,
            ...(entry.project === undefined ? {} : { project: entry.project }),
            time: settings.time,
            labelFill: settings.labels.fill,
            severityColors: settings.labels.severityColors,
            historyTime: settings.activityTime,
            stateDays: settings.staleDays,
        };
    });

    return { v: 1, cases };
}

// MARK: files

/** The four tables as the code answers now. */
export function buildTables(): Record<TableName, unknown> {
    return inTableZone(() => ({
        labels: labelTable(),
        times: timeTable(),
        dates: dateTable(),
        settings: settingsTable(),
    }));
}

export function tablePath(name: TableName): string {
    return join(moduleDir(import.meta), TABLE_FILES[name]);
}

/** The text a table is written as: the same bytes for the same answers. */
export function tableText(table: unknown): string {
    return `${SafeJSON.stringify(table, null, 4)}\n`;
}

async function main(): Promise<void> {
    const check = process.argv.includes("--check");
    const tables = buildTables();
    const stale: string[] = [];

    for (const name of Object.keys(TABLE_FILES) as TableName[]) {
        const path = tablePath(name);
        const text = tableText(tables[name]);

        if (check) {
            const file = Bun.file(path);
            const saved = (await file.exists()) ? await file.text() : "";

            if (saved !== text) {
                stale.push(path);
            }

            continue;
        }

        await Bun.write(path, text);
        out.println(`work tables: wrote ${path}`);
    }

    if (stale.length > 0) {
        out.printlnErr(`work tables: old, run bun src/work/ui/lib/__fixtures__/make.ts:\n${stale.join("\n")}`);
        process.exitCode = 1;
        return;
    }

    if (check) {
        out.println("work tables: every file matches the code");
    }
}

if (import.meta.main) {
    await main();
}
