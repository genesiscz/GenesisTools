/**
 * One formatter per method of `workApi`. The table is typed by the results, so a method without a formatter does not
 * compile. A table shape gives md, json-compact and toon with no more code.
 */
import { PATH_KINDS } from "@genesiscz/utils/app-links/path-links";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { workRemindedCommand, workWeekWithoutCalendarCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    defineFormatter,
    type FormatContext,
    type Formatter,
    nextActionLine,
    type TableShape,
} from "@genesiscz/utils/output/formatter";
import type { Reply } from "@genesiscz/utils/output/reply";
import { clipOneLine, escapeTerminalControls } from "@genesiscz/utils/string";
import type { AgentStart, AgentsResult, StartAgentResult } from "./agents/shapes";
import type { AiUsageResult } from "./ai-usage/shapes";
import { aiUsageText } from "./ai-usage/text";
import { type ChangesResult, changeSummary } from "./changes";
import type { AssignData } from "./comment";
import type { SyncReport } from "./connectors/sync";
import type { ContextFact } from "./context";
import type { ConfigResult, ContextResult, ListResult, TreeResult, WorkResults } from "./handlers";
import type {
    IntakeRunResult,
    IntegrationRow,
    IntegrationsResult,
    IntegrationUseResult,
    LastRead,
    OutboxResult,
    OutboxRow,
    ReadersResult,
    ReplyResult,
} from "./integrations/shapes";
import type { CloseCheck, OutsideBlocker, WaitingFor, WaitingRow } from "./model/item";
import { OUTSIDE_HEAD, OUTSIDE_TEXT, originText, outsideText, type RowOrigin } from "./model/origin";
import type { MovedPayload } from "./model/payloads";
import type { RowPairings } from "./pairing-rows";
import type { Person } from "./people/types";
import type { ConnectorShown } from "./ports";
import type { ItemRow, ShowResult, TriageRow } from "./read";
import type { ReopenData } from "./reopen";
import type { RoutineRow, RoutineSetResult, RoutinesResult, RoutinesRunResult } from "./routines/shapes";
import type { WriteData } from "./service";
import type { SessionRow, SessionsResult } from "./sessions";
import type { SprintRow } from "./sprints";
import type { Facets, OutlineResult } from "./tree";
import type { TriggerDef, TriggerRunReport, TriggersResult } from "./triggers/types";
import type { WeekAcceptResult, WeekResult } from "./week/shapes";
import type { PersonWaits, ReminderDraftResult, ReminderWriteResult } from "./wire";

function personLine(person: Person): string {
    const handle = escapeTerminalControls(person.handle);
    const name = escapeTerminalControls(person.name);
    return `${handle}  ${name}  ${person.access}  ${person.id}${person.revokedTs !== null ? "  revoked" : ""}`;
}

function connectorShownLines(d: ConnectorShown): string[] {
    return [
        `${d.enabled ? "on" : "off"}  ${escapeTerminalControls(d.status)}`,
        ...d.ways.map(
            (way) =>
                `${way.inUse ? "*" : " "} ${way.id}  ${escapeTerminalControls(way.label)}  ${way.ready ? "ready" : "not ready"}${way.detail !== undefined ? `  ${escapeTerminalControls(way.detail)}` : ""}`
        ),
    ];
}

const ROW_COLUMNS: TableShape["columns"] = [
    { key: "slot", title: "Slot" },
    { key: "ref", title: "Ref" },
    { key: "state", title: "State" },
    { key: "type", title: "Type" },
    { key: "severity", title: "Sev" },
    { key: "worker", title: "Worker" },
    { key: "assignee", title: "Assignee" },
    { key: "title", title: "Title", max: 100 },
];

/** "UX · answer": whom an item waits for, and for what. */
export function waitingLine(wait: Pick<WaitingRow, "who" | "what">): string {
    return `${wait.who} · ${wait.what}`;
}

/** The wait and the close check of show, above its fields; a finished item still shows its close check. */
function waitLines(wait: WaitingFor | undefined, check: CloseCheck | undefined): string[] {
    const lines: string[] = [];

    if (wait !== undefined) {
        // Snooze (w_5ijkz4x5): a wait with an until reads as the snooze it is.
        lines.push(
            wait.until !== undefined
                ? `Snoozed until ${wait.until.replace("T", " ")} · since ${wait.since.slice(0, 10)}`
                : `Waiting for: ${waitingLine(wait)} · since ${wait.since.slice(0, 10)}`
        );

        if (wait.note !== undefined) {
            lines.push(`  ${escapeTerminalControls(wait.note)}`);
        }

        if (wait.link !== undefined) {
            lines.push(`  ${wait.link}`);
        }
    }

    if (check !== undefined) {
        lines.push("How to verify it can be closed:", ...check.text.split("\n").map((line) => `  ${line}`));

        if (check.command !== undefined) {
            lines.push(`  $ ${escapeTerminalControls(check.command)}`);
        }
    }

    return lines;
}

/** "r3  github-pr https://…  on approved → ready". */
/** A stored UTC time as the local minute the reader lives in ("2026-12-09 23:32"), never a sliced ISO string. */
function minuteOf(ts: string): string {
    return formatLocalDateTimeStamp(ts, { seconds: false });
}

function triggerDefLine(
    def: TriggerDef,
    wait: WaitingFor | undefined,
    blockers: readonly OutsideBlocker[] = []
): string {
    const arg = def.arg !== undefined ? ` ${def.arg}` : "";
    // Snooze (w_5ijkz4x5): a snooze makes a fromWait trigger too, so the line names which wait made it.
    const maker = wait?.until !== undefined ? "the snooze" : "the review wait";
    const fromWait = def.fromWait === true ? `  (from ${maker})` : "";
    // Outside blockers (w_v164gb6b): the line names the blocker the trigger clears.
    const clears = blockers.find((blocker) => blocker.triggers.includes(def.id));
    const blockerNote = clears !== undefined ? `  (clears the blocker ${clears.id})` : "";
    return `${def.id}  ${def.kind} ${def.target}  on ${def.on}${arg} → ${def.effect}${fromWait}${blockerNote}`;
}

/** The daemon task of the trigger checks, as triggersInstall answers. */
export interface TriggersTaskView {
    task: string;
    installed: boolean;
    every?: string;
    command?: string;
}

export const triggersTaskFormatter = defineFormatter<TriggersTaskView>({
    text: (d) =>
        d.installed
            ? [`the daemon task ${d.task} runs the triggers ${d.every ?? ""}`, `  ${d.command ?? ""}`]
            : d.command !== undefined
              ? [
                    `the daemon task ${d.task} is not installed; an install runs the triggers ${d.every ?? ""}`,
                    `  ${d.command}`,
                ]
              : [`the daemon task ${d.task} is not installed; no daemon runs the triggers`],
});

/** The triggersUninstall answer: what the call removed, or (a dry run) what an uninstall would remove. */
export const triggersUninstallFormatter = defineFormatter<{ task: string; installed: boolean; removed: boolean }>({
    text: (d) =>
        d.removed
            ? [
                  `removed the daemon task ${d.task}; the trigger checks and the reminders stop on this Mac until an install, and the saved triggers stay`,
              ]
            : d.installed
              ? [
                    `the daemon task ${d.task} is installed; an uninstall removes it and stops the trigger checks and the reminders`,
                ]
              : [`the daemon task ${d.task} is not installed; no daemon runs the triggers`],
});

/** What an integration left out, in words. A reason with no words here prints as its code. */
const LEFT_OUT: Readonly<Record<string, string>> = {
    "scope-not-named": "in a place that nobody named",
    "named-gone": "for a name that you gave whose chat is not there any more",
    "before-first-day": "from before the first day",
    "another-person": "for another person",
    "unknown-person": "with no named person",
    stranger: "from somebody you never wrote to",
    promotion: "that Mail holds for promotions",
    "left-out-sender": "from a sender that you left out",
    "same-again": "of a series, read once",
    "dropped-before": "of a kind that you dropped before",
    "answered-already": "answered already",
    "sent-to-self": "that you sent to yourself only",
    "sent-automatic": "that your mail program sent by itself",
    "sent-forward-bare": "that you passed on with no words of your own",
    "sent-to-many": "that you sent to a list or to more than 10 people",
    "sent-answered": "that you sent and that got an answer since",
    "sent-without-reader": "that you sent, which only a model can read (none is chosen)",
    "no-reader": "that only a model can judge (none is chosen)",
    "owner-not-known": "with nobody known as the owner",
    "no-summary": "with no summary",
    "no-copy": "with no copy of the recording",
    "no-judge": "that a model would read (this run asked none)",
    "no-task": "that the model found no task in",
    "not-judged": "that the model gave no answer for",
    "not-readable": "that do not read",
    "no-title": "with no words",
    "bad-due": "with a due day that is no day (filed without it)",
};

function readText({ read, made, known, counts, unnamed }: Omit<LastRead, "at">): string[] {
    const left = Object.entries(counts).map(([why, count]) => `${count} ${LEFT_OUT[why] ?? why}`);
    return [
        `  read ${read}: ${made} filed, ${known} known${left.length > 0 ? `; left out: ${left.join(", ")}` : ""}`,
        ...(unnamed.length > 0 ? [`  nobody named: ${unnamed.map(escapeTerminalControls).join(", ")}`] : []),
    ];
}

function readerLine({ reader, callsPerDay, today, does, notes }: NonNullable<IntegrationRow["ai"]>): string {
    if (reader.by === "off") {
        return `no model reads. One ${does} (--ai '{"reader": {"by": "account"}}')`;
    }

    const named = {
        account: reader.by === "account" ? (reader.account ?? "a subscription, asked once") : "",
        proxy: reader.by === "proxy" ? `ai-proxy ${reader.model}` : "",
        jev: "Jev",
    }[reader.by];
    const paid = reader.paid ? ", which costs money for each call" : "";
    const owner = notes ? ", with your notes about yourself" : "";
    return `a model reads: ${escapeTerminalControls(named)}${paid}${owner}. ${today} of ${callsPerDay} calls today`;
}

function integrationText(row: IntegrationRow): string[] {
    const scopes = Object.entries(row.scopes).map(([name, { project, from }]) => `${name} → ${project} (from ${from})`);
    return [
        `${row.id}  ${row.enabled ? "on" : "off"}  ${row.project === null ? "not set up" : `items go to ${row.project}`}`,
        ...(scopes.length > 0 ? [`  may read: ${scopes.map(escapeTerminalControls).join(", ")}`] : []),
        ...(row.actions.length > 0
            ? [`  may send: ${row.actions.map(({ id, level }) => `${id} (${level})`).join(", ")}`]
            : []),
        ...(row.ai === null ? [] : [`  ${readerLine(row.ai)}`]),
        ...(row.lastRun === null ? [] : [`  last run ${minuteOf(row.lastRun)}  ${row.outcome ?? ""}`]),
        ...(row.problem === null ? [] : [`  problem: ${escapeTerminalControls(row.problem)}`]),
        ...(row.since === null ? [] : [`  still reads what is there since ${row.since}`]),
        ...(row.lastRead === null ? [] : readText(row.lastRead)),
    ];
}

const startLine = ({ agent, account, name, error, ts }: AgentStart) =>
    `${minuteOf(ts)}  ${agent} (${account}) ${error === null ? `started${name === null ? "" : ` as ${name}`}` : `did not start: ${error}`}`;

const outLine = ({ item, place, state, note, ts }: OutboxRow) =>
    `${minuteOf(ts)}  ${state}  ${item} → ${escapeTerminalControls(place)}${note === null ? "" : `  ${escapeTerminalControls(note)}`}`;

function intakeText({ reports, dryRun }: IntakeRunResult): string[] {
    return reports.flatMap((report) => [
        `${report.integration}  ${report.outcome}${report.until === undefined ? "" : `: another run reads it. If that run was killed, its lock ends at ${minuteOf(report.until)}`}`,
        ...(report.problem === null ? [] : [`  ${escapeTerminalControls(report.problem)}`]),
        ...(report.fix === null ? [] : [`  ${report.fix.sentence} ${report.fix.command}`]),
        ...(report.read === 0 ? [] : readText(report)),
        ...(dryRun && report.preview.length > 0
            ? [
                  `  would file. ${OUTSIDE_HEAD}`,
                  ...report.preview.map(
                      ({ title, project, place, at, waitsFor }) =>
                          `  > ${escapeTerminalControls(title)}  (${escapeTerminalControls(place)}, ${minuteOf(at)}, to ${project}${waitsFor === undefined ? "" : `, waits for ${escapeTerminalControls(waitsFor)}`})`
                  ),
              ]
            : []),
    ]);
}

const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function weekText({ days, standing, proposals, left, calendar, unranked }: WeekResult): string[] {
    const head =
        calendar.state === "blocked"
            ? [
                  `The calendar cannot be read: ${escapeTerminalControls(calendar.reason ?? "")}`,
                  ...(calendar.fix === null ? [] : [`  ${escapeTerminalControls(calendar.fix)}`]),
                  `Plan without it: ${workWeekWithoutCalendarCommand()}`,
              ]
            : calendar.state === "without"
              ? ["Planned without the calendar: meetings are not counted."]
              : [];
    return [
        ...head,
        ...days.map(({ day, past, free, room, meetings }) => {
            const hours =
                free === null || room === null ? "free hours not known" : `${free} h free, ${room} h for new work`;
            const met =
                meetings === null
                    ? ""
                    : `  ${meetings.count} ${meetings.count === 1 ? "meeting" : "meetings"} (${meetings.hours} h)`;
            return `${day}  ${past ? "over" : hours}${met}`;
        }),
        // These stand in the week already; what follows them is only proposed.
        ...[...standing]
            .sort((a, b) => a.day.localeCompare(b.day))
            .map(
                (row) =>
                    `already planned  ${row.day}  ${row.ref}  ${row.hours === 0 ? "goes on" : `${row.hours} h`}  ${escapeTerminalControls(row.title)}`
            ),
        ...proposals.flatMap((row) => [
            `${row.ref}  ${row.start} to ${row.due}  ${row.hours} h  ${escapeTerminalControls(row.title)}`,
            `    ${escapeTerminalControls(row.why)}`,
        ]),
        ...left.map((row) => `not planned  ${row.ref}  ${escapeTerminalControls(row.title)}: ${row.why}`),
        ...(unranked > 0
            ? [
                  `Not planned for lack of a severity and a due day: ${unranked} open ${unranked === 1 ? "item" : "items"}.`,
              ]
            : []),
    ];
}

function routineText(row: RoutineRow): string[] {
    const days = row.days === null ? "every day" : row.days.map((day) => DAY_NAMES[day - 1]).join(" ");
    const when =
        row.at !== null
            ? `${row.at} ${days}`
            : row.minutesBefore !== null
              ? `${row.minutesBefore} minutes before a meeting`
              : "";
    return [
        `${row.id}  ${row.enabled ? "on" : "off"}  ${escapeTerminalControls(row.label)}  ${when}`,
        `  tells ${row.reads.join(", ")} to ${row.deliver.join(", ")}`,
        ...(row.lastRun === null ? [] : [`  last ${minuteOf(row.lastRun)}  ${row.outcome ?? ""}`]),
        ...(row.problem === null ? [] : [`  problem: ${escapeTerminalControls(row.problem)}`]),
    ];
}

function routinesRunText({ reports }: RoutinesRunResult): string[] {
    return reports.length === 0
        ? ["nothing is due"]
        : reports.flatMap(({ routine, outcome, to, problem, fix, text }) => [
              `${routine}  ${outcome}${to.length > 0 ? `  to ${to.join(", ")}` : ""}`,
              ...(problem === null ? [] : [`  ${escapeTerminalControls(problem)}`]),
              ...(fix === null ? [] : [`  ${fix}`]),
              ...(text === null ? [] : text.split("\n").map((one) => `  ${escapeTerminalControls(one)}`)),
          ]);
}

function triggersText(data: TriggersResult): string[] {
    const rows = data.rows.map((row) => {
        const state = row.state;
        const last = state.lastCheckTs === null ? "never checked" : `checked ${minuteOf(state.lastCheckTs)}`;
        const error =
            state.lastError !== null ? `  failed ${state.failures}x: ${clipOneLine(state.lastError, 120)}` : "";
        return `${row.item}  ${row.def.id}  ${row.label} → ${row.def.effect}  ${last}${error}  ${row.title}`;
    });
    const scheduled =
        data.scheduled === true
            ? []
            : [
                  data.scheduled === null
                      ? "(the daemon config could not be read: nothing may run these triggers)"
                      : "(no daemon task runs these triggers; install it with triggers-install)",
              ];
    const { due, wait, calls } = data.reminders;
    return [
        ...(rows.length > 0 ? rows : ["(no triggers)"]),
        `reminders: due days ${due.enabled ? `on, from ${String(due.hour).padStart(2, "0")}:00` : "off"}; waits ${wait.enabled ? `after ${wait.afterDays} days` : "off"}; a banner ${calls.hold ? "waits for the end of a call" : "comes during a call too"}`,
        ...scheduled,
    ];
}

function triggerRunText(d: TriggerRunReport): string[] {
    const skipped = d.skipped.map((s) => `${s.count} ${s.reason}`).join(", ");
    return [
        `${d.dryRun ? "dry run: " : ""}checked ${d.checked}, fired ${d.fired.length}, failed ${d.failed.length}${skipped ? `, skipped ${skipped}` : ""}, reminded ${d.reminded.length} (power ${d.power})`,
        ...d.fired.map((f) => `  ${d.dryRun ? "would fire" : "fired"} ${f.item} ${f.trigger}: ${f.text}`),
        ...d.failed.map((f) => `  failed ${f.item} ${f.trigger}: ${clipOneLine(f.error, 160)}`),
        ...d.reminded.map((r) => `  ${d.dryRun ? "would remind" : "reminded"} ${r.item} (${r.reminder}): ${r.text}`),
    ];
}

/** Fields show prints in blocks of their own, not as raw values. */
const BLOCK_FIELDS: ReadonlySet<string> = new Set(["waitingFor", "closeCheck", "triggers", "blockers", "origin"]);

/** A list row with picked columns: the wait reads as "UX · answer", not as an object. */
function pickedRow(row: Record<string, unknown>): Record<string, unknown> {
    const wait = row.waiting;

    if (wait === undefined || wait === null || typeof wait !== "object" || !("who" in wait) || !("what" in wait)) {
        return row;
    }

    const until = "until" in wait && typeof wait.until === "string" ? ` · until ${wait.until}` : "";
    return { ...row, waiting: `${String(wait.who)} · ${String(wait.what)}${until}` };
}

export function rowLine(row: ItemRow): string {
    // Assignee (w_vzmvwho2): "@alice" after the worker, only when one is set.
    const assignee = row.assignee !== undefined ? [`@${row.assignee}`] : [];
    const cells = [row.ref, row.state, row.type, row.severity ?? "-", row.worker ?? "-", ...assignee, row.title];
    return (row.slot ? [row.slot, ...cells] : cells).join("  ");
}

/** "came from Meetings · Harbor sync", "came from Bob in Teams · Pier group", "you said it in Crew chat". */
function cameFrom(origin: RowOrigin): string {
    const lead = origin.who === null ? "came from " : origin.who.self ? "" : "came ";
    return `${lead}${escapeTerminalControls(originText(origin))}  ${minuteOf(origin.at)}`;
}

/** Where an integration found it, under its row. The sender and the place stay outside text after the accept too. */
function originLines({ origin }: Pick<ItemRow, "origin">, indent = "    "): string[] {
    return origin === undefined ? [] : [`${indent}${cameFrom(origin)}  (${OUTSIDE_TEXT})`];
}

/** The pairings a `list --pairing` row carries, one indented line each. */
function pairingLines(row: RowPairings): string[] {
    return (row.pairings ?? []).map(
        (pairing) =>
            `    ${escapeTerminalControls(pairing.connector)} ${escapeTerminalControls(pairing.remoteKey)}  ${pairing.state}${pairing.note ? `: ${clipOneLine(escapeTerminalControls(pairing.note), 160)}` : ""}`
    );
}

function isItemRow(row: ListResult[number]): row is ItemRow & RowPairings {
    return (
        typeof row.ref === "string" &&
        typeof row.state === "string" &&
        typeof row.type === "string" &&
        typeof row.title === "string" &&
        typeof row.project === "string"
    );
}

const writeFormatter = defineFormatter<WriteData>({
    text(data) {
        const lines = data.items.map((item) => `${item.id}  ${item.state}  ${item.type}  ${item.title}`);

        if (data.handoff !== undefined) {
            lines.unshift(`handoff ${data.handoff}`);
        }

        if (data.noop) {
            lines.push("(no change)");
        }

        return lines;
    },
    table(data) {
        return {
            columns: ROW_COLUMNS.filter((c) => c.key !== "slot" && c.key !== "worker" && c.key !== "assignee"),
            rows: data.items.map((item) => ({
                ref: item.id,
                state: item.state,
                type: item.type,
                severity: item.severity,
                title: item.title,
            })),
        };
    },
});

/** An add or an edit: the items, then whom it told when it gave the item to a session (w_avqbr4be). */
const assignFormatter = defineFormatter<AssignData>({
    text(data, ctx) {
        const lines = writeFormatter.text(data, ctx);
        const told = data.told;

        if (told !== undefined) {
            const r = told.receipt;
            lines.push(
                `told the assignee: ${r.outcome} to ${told.worker.harness} ${told.worker.sessionId ?? "?"}${r.route ? ` via ${r.route}` : ""}${r.target ? ` (${r.target})` : ""}`
            );
        }

        return lines;
    },
    table: (data) => writeFormatter.table?.(data) ?? { columns: [], rows: [] },
});

/** The reason and the rule of a role override the change carries, for the end of its log line. */
function overrideNote(change: ShowResult["log"][number]): string {
    const facts = change.stamp?.facts ?? [];
    const why = facts.find((fact) => fact.path === "role-override");

    if (why === undefined) {
        return "";
    }

    const singleLine = (value: string) =>
        // biome-ignore lint/suspicious/noControlCharactersInRegex: audit display must remove terminal controls.
        value.replaceAll(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 100);
    const reason = singleLine(why.value);
    const rules = facts.filter((fact) => fact.path === "role-override.rule").map((fact) => singleLine(fact.value));
    return `  [override: ${reason}${rules.length > 0 ? `; ${rules.join("; ")}` : ""}]`;
}

// Sprints (w_jdvvcrif).
/** "s_ab12cd34  Proj  Sprint 12  2026-12-01 → 2026-12-14  current". */
function sprintLine(sprint: SprintRow): string {
    return `${sprint.id}  ${sprint.project}  ${sprint.name}  ${sprint.start} → ${sprint.end}${sprint.current ? "  current" : ""}`;
}

// Outside blockers (w_v164gb6b).
/** "Blocked by: owner/repo#42 (b5) · until it merges or closes", one line each, the note under it. */
function blockerLines(blockers: readonly OutsideBlocker[] | undefined): string[] {
    if (blockers === undefined || blockers.length === 0) {
        return [];
    }

    return blockers.flatMap((blocker) => [
        `Blocked by: ${blocker.label} (${blocker.id}) · ${blocker.triggers.length > 0 ? "its trigger clears it" : "unblock clears it"} · since ${blocker.addedTs.slice(0, 10)}`,
        ...(blocker.note !== undefined ? [`  ${blocker.note}`] : []),
    ]);
}

/** The proof of the newest finish, with its commits, while the item still counts as finished. */
function proofLines({ item, log }: ShowResult): string[] {
    if (item.state !== "fixed" && item.state !== "done") {
        return [];
    }

    const payload = log
        .map((change) => (change.kind === "moved" ? (change.payload as MovedPayload) : undefined))
        .findLast((moved) => moved?.proof !== undefined);

    if (payload?.proof === undefined) {
        return [];
    }

    const { text, commits = [] } = payload.proof;
    return [
        "proof:",
        ...text.split(/\r?\n/).map((line) => `  ${escapeTerminalControls(line)}`),
        ...(commits.length > 0 ? [`  commits: ${commits.map(escapeTerminalControls).join(" ")}`] : []),
    ];
}

/** The title, and for an item that an integration found, where it came from. */
function titleLines({ item: { title, fields }, titleOutside }: Pick<ShowResult, "item" | "titleOutside">): string[] {
    const { origin } = fields;
    const unaccepted = titleOutside === true;
    return origin === undefined
        ? [title]
        : [
              ...(unaccepted ? [] : [escapeTerminalControls(title)]),
              ...outsideText({ title, origin, unaccepted }).map(escapeTerminalControls),
              `${cameFrom(origin)}${origin.link === null ? "" : `  ${escapeTerminalControls(origin.link)}`}`,
          ];
}

function showText(data: ShowResult, section: string | undefined): string[] {
    const { item } = data;
    const head = [
        `${item.id}  ${item.state}  ${item.type}${item.severity ? `  ${item.severity}` : ""}  ${item.project}`,
        ...titleLines(data),
        ...(data.ancestors.length > 0 ? [`path: ${data.ancestors.map((row) => row.ref).join(" > ")}`] : []),
        ...(data.rollup !== undefined ? [`below: ${data.rollup.open}/${data.rollup.total} open`] : []),
    ];
    const fieldLines = Object.entries(item.fields)
        .filter(([k]) => !BLOCK_FIELDS.has(k))
        .map(([k, v]) => `  ${k}: ${typeof v === "string" ? v : SafeJSON.stringify(v)}`);
    const waits = [
        ...waitLines(item.fields.waitingFor, item.fields.closeCheck),
        ...blockerLines(item.fields.blockers),
        ...(item.fields.triggers !== undefined && item.fields.triggers.length > 0
            ? [
                  "Triggers:",
                  ...item.fields.triggers.map(
                      (def) => `  ${triggerDefLine(def, item.fields.waitingFor, item.fields.blockers)}`
                  ),
              ]
            : []),
    ];
    const refs = [
        ...data.refs.out.map((r) => `  → ${r.kind}${r.slot ? ` ${r.slot}` : ""} ${r.to}`),
        ...data.refs.in.map((r) => `  ← ${r.kind}${r.slot ? ` ${r.slot}` : ""} ${r.from}`),
    ];
    const log = data.log.map(
        (c) =>
            `  ${minuteOf(c.ts)}  ${c.kind}  ${c.actor.sessionTitle ?? c.actor.sessionId ?? c.actor.harness}${changeSummary(c)}${overrideNote(c)}`
    );

    switch (section) {
        case "body":
            return [...head, item.body ?? "(no body)", ...(item.acceptance ? [`acceptance: ${item.acceptance}`] : [])];
        case "log":
            return [...head, "log:", ...log];
        case "refs":
            return [...head, "refs:", ...refs, ...data.pointers.map((p) => `  ⇢ ${p.kind}:${p.target}`)];
        case "context":
            return [
                ...head,
                ...data.log.filter((c) => c.stamp).map((c) => `  ${c.seq}: ${SafeJSON.stringify(c.stamp)}`),
            ];
        default:
            return [
                ...head,
                ...waits,
                ...proofLines(data),
                ...(fieldLines.length > 0 ? ["fields:", ...fieldLines] : []),
                ...(refs.length > 0 ? ["refs:", ...refs] : []),
                ...(data.members && data.members.length > 0
                    ? ["members:", ...data.members.flatMap((m) => [`  ${rowLine(m)}`, ...originLines(m, "      ")])]
                    : []),
                ...(data.members === undefined && data.children.length > 0
                    ? ["children:", ...data.children.flatMap((m) => [`  ${rowLine(m)}`, ...originLines(m, "      ")])]
                    : []),
                `log: ${data.log.length} changes (--section log)`,
            ];
    }
}

function outlineText(data: OutlineResult): string[] {
    if (data.nodes.length === 0) {
        return ["(no items)"];
    }

    const lines = data.nodes.flatMap((node) => {
        const indent = "  ".repeat(node.depth);
        const below = node.rollup.total > 0 ? `  ${node.rollup.open}/${node.rollup.total} open` : "";
        const row = [node.ref, node.state, node.type].join("  ");
        const path = node.match || node.type === "project" ? "" : "  (path)";
        return [
            `${indent}${node.slot ? `${node.slot}  ` : ""}${row}${below}  ${node.title}${path}`,
            ...originLines(node, `${indent}    `),
        ];
    });
    return data.truncated ? [...lines, "(cut at the limit: narrow it with --root, or raise --limit)"] : lines;
}

function countsLine(counts: Record<string, number>): string {
    const parts = Object.entries(counts).map(([name, count]) => `${name} ${count}`);
    return parts.length > 0 ? parts.join(", ") : "-";
}

function factLine(fact: ContextFact, explain: boolean): string {
    const how = `${fact.how.method}${fact.how.strength ? ` ${fact.how.strength}` : ""}: ${fact.how.source}`;
    return explain
        ? `${fact.path} = ${fact.value}  (${how}; ${fact.how.evidence})`
        : `${fact.path} = ${fact.value}  (${how})`;
}

function triageText(rows: TriageRow[], ctx: FormatContext): string[] {
    if (rows.length === 0) {
        return ["nothing dangles"];
    }

    const lines: string[] = [];
    let group = "";

    for (const row of [...rows].sort((a, b) => a.group.localeCompare(b.group))) {
        if (row.group !== group) {
            group = row.group;
            lines.push(`${group}:`);
        }

        const title = escapeTerminalControls(row.title);
        lines.push(`  ${row.ref}  ${row.type}  ${row.severity ?? "-"}  ${title}`, ...originLines(row, "      "));
        const details: [string, string | undefined][] = [
            ["where", row.where],
            ["why", row.why],
            ["user sees", row.userSees],
            [
                "spotted in",
                row.spottedIn ? `${row.spottedIn.ref} (${row.spottedIn.state}) ${row.spottedIn.title}` : undefined,
            ],
            ["spotted by", row.origin === undefined ? row.spottedBy : undefined],
            ["fixed by", row.group === "awaits-owner" ? row.worker : undefined],
        ];

        for (const [label, value] of details) {
            if (value !== undefined) {
                lines.push(`      ${label}: ${value}`);
            }
        }
        for (const action of row.next) {
            lines.push(`      ${nextActionLine(action, ctx.door)}`);
        }
    }

    return lines;
}

function roleText(value: "anyone" | readonly string[]): string {
    return value === "anyone" ? "anyone" : value.length === 0 ? "nobody" : value.join(", ");
}

function liveWord(live: boolean | null): string {
    return live === null ? "?" : live ? "live" : "gone";
}

/** "live  nabidky-2.0  Claude Code a1523c66  atlas-web  2026-12-15 17:40  3 items"; no title shows as such. */
function sessionLine(row: SessionRow): string {
    return [
        liveWord(row.live).padEnd(4),
        row.title !== null ? clipOneLine(escapeTerminalControls(row.title), 60) : "(no title)",
        `${row.harnessLabel ?? row.harness} ${row.sessionId.slice(0, 8)}`,
        row.project ?? "",
        minuteOf(row.lastAt),
        row.items > 0 ? `${row.items} ${row.items === 1 ? "item" : "items"}` : "",
    ]
        .filter((part) => part.length > 0)
        .join("  ");
}

/** Options a door passes to a formatter that has views (`show --section`, `context --explain`, `config --explain`). */
export interface ViewOptions {
    section?: string;
    explain?: boolean;
}

function idList(ids: readonly string[]): string {
    const shown = ids.slice(0, 20).join(", ");
    return ids.length > 20 ? `${shown} and ${ids.length - 20} more` : shown;
}

/** One pass of the sync, or its preview: the counts, then each held or failed item with its reason, then the notes. */
function syncLines(d: SyncReport): string[] {
    const lines: string[] = [];
    if (d.skipped !== undefined) {
        lines.push(`lease lost or held by another runner: ${d.skipped}`);
    }

    if (d.preview !== undefined) {
        const { create, update, hold } = d.preview;
        lines.push(
            `preview, nothing sent: ${create.length} to make outside, ${update.length} to update, ${hold.length} held`
        );

        for (const [label, ids] of [
            ["make", create],
            ["update", update],
        ] as const) {
            if (ids.length > 0) {
                lines.push(`  ${label}: ${idList(ids)}`);
            }
        }
    } else {
        lines.push(`${d.pushed} pushed, ${d.held} held, ${d.failed} failed, ${d.drift} drift`);
    }

    for (const problem of d.problems ?? []) {
        const note = escapeTerminalControls(problem.note.split("\n")[0].slice(0, 300));
        lines.push(`  ${problem.state} ${problem.item} (${problem.connector}): ${note}`);
    }

    for (const note of d.notes ?? []) {
        lines.push(`  note: ${escapeTerminalControls(note)}`);
    }

    return lines;
}

export function workFormatters(view: ViewOptions = {}): { [M in keyof WorkResults]: Formatter<WorkResults[M]> } {
    return {
        aiUsage: defineFormatter<AiUsageResult>({ text: aiUsageText }),
        waits: defineFormatter<PersonWaits[]>({
            text: (people) =>
                people.length === 0
                    ? ["(nobody is late: nothing waits that long, or they were reminded lately)"]
                    : people.flatMap((person) => [
                          `${escapeTerminalControls(person.who)}  ${person.days} days  ${person.items.length} waiting${person.remindedAt === null ? "" : `  reminded ${minuteOf(person.remindedAt)}`}`,
                          ...person.items.flatMap((item) => [
                              ...(item.unaccepted ? [`    ${OUTSIDE_HEAD}`] : []),
                              `    ${item.ref}  ${item.unaccepted ? "> " : ""}${escapeTerminalControls(item.title)}  (${item.what}, ${item.days} days, since ${minuteOf(item.since)})`,
                          ]),
                          ...(person.open !== undefined ? [`    open: ${escapeTerminalControls(person.open)}`] : []),
                      ]),
        }),
        reminderDraft: defineFormatter<ReminderDraftResult>({
            text: (data) => [
                `To ${escapeTerminalControls(data.who)} (${data.tone}, ${data.language}). Nothing was sent.`,
                ...(data.outside !== undefined ? [`${OUTSIDE_HEAD} a title below comes from outside.`] : []),
                "",
                ...data.text.split("\n").map(escapeTerminalControls),
                "",
                `After you send it: ${escapeTerminalControls(workRemindedCommand(data.who))}`,
            ],
        }),
        reminderWrite: defineFormatter<ReminderWriteResult>({
            text: (data) => [
                `To ${escapeTerminalControls(data.who)} (${data.tone}, ${data.language}), written by ${escapeTerminalControls(data.by)}. Nothing was sent.`,
                "",
                ...data.text.split("\n").map(escapeTerminalControls),
            ],
        }),
        reminded: defineFormatter<WriteData>({
            text: (data) => [
                ...(data.marks ?? []).map(({ ref, from, to }) =>
                    to === null
                        ? `${ref}: the reminder note is taken back`
                        : `${ref}: reminded ${minuteOf(to)}${from === null ? "" : ` (before: ${minuteOf(from)})`}`
                ),
                ...(data.kept ?? []).map((ref) => `${ref}: left as it is, its reminder note changed since`),
            ],
        }),
        week: defineFormatter<WeekResult>({ text: weekText }),
        weekAccept: defineFormatter<WeekAcceptResult>({
            text: ({ items }) => items.map(({ ref, start, due }) => `${ref}: start ${start}, due ${due}`),
        }),
        list: defineFormatter<ListResult>({
            text: (rows) =>
                rows.length === 0
                    ? ["(no items)"]
                    : rows.flatMap((row) =>
                          isItemRow(row)
                              ? [
                                    rowLine(row),
                                    ...originLines(row),
                                    // A picked row without its origin still says that its title is outside text.
                                    ...("outside" in row && row.origin === undefined ? [`    (${OUTSIDE_TEXT})`] : []),
                                    ...pairingLines(row),
                                ]
                              : [SafeJSON.stringify(pickedRow(row))]
                      ),
            table: (rows) => ({
                columns:
                    rows.length > 0 && !isItemRow(rows[0])
                        ? Object.keys(rows[0]).map((key) => ({ key, title: key }))
                        : ROW_COLUMNS,
                rows: rows.map((row) => pickedRow({ ...row })),
            }),
        }),
        count: defineFormatter<WorkResults["count"]>({
            text: (d) => [`${d.count} ${d.count === 1 ? "item" : "items"}`],
        }),
        projects: defineFormatter<string[]>({ text: (projects) => projects }),
        openers: defineFormatter<WorkResults["openers"]>({
            text: (data) => [
                ...PATH_KINDS.map((kind) => `${kind}: ${data.defaults[kind]}`),
                ...data.openers.map(
                    (opener) =>
                        `${opener.id}  ${opener.label}  opens ${opener.opens.join(", ")}  ${opener.off !== undefined ? `off: ${opener.off}` : (opener.open ?? "no link")}`
                ),
            ],
        }),
        changes: defineFormatter<ChangesResult>({
            text: (d) =>
                d.changes.length === 0
                    ? [`(no changes; head ${d.head})`]
                    : d.changes.map(
                          (c) =>
                              `${c.seq}  ${minuteOf(c.ts)}  ${c.project}  ${c.item}  ${c.actor}  ${c.summary}${c.outside === true ? `  (${OUTSIDE_TEXT})` : ""}`
                      ),
            table: (d) => ({
                columns: [
                    { key: "seq", title: "Seq" },
                    { key: "ts", title: "When" },
                    { key: "project", title: "Project" },
                    { key: "item", title: "Item" },
                    { key: "actor", title: "Who" },
                    { key: "summary", title: "What", max: 100 },
                ],
                rows: d.changes.map((c) => ({ ...c })),
            }),
        }),
        show: defineFormatter<ShowResult>({ text: (data) => showText(data, view.section) }),
        tree: defineFormatter<TreeResult>({
            text: (data) => [
                `project ${data.project}: ${data.containers.length} open containers, ${data.spotted} spotted`,
                ...data.containers.flatMap((c) => [
                    `${c.ref}  ${c.type}  ${c.state}  ${c.open}/${c.total} open  ${c.title}`,
                    ...c.members.flatMap((m) => [`  ${rowLine(m)}`, ...originLines(m, "      ")]),
                ]),
            ],
        }),
        outline: defineFormatter<OutlineResult>({
            text: outlineText,
            table: (data) => ({
                columns: [
                    { key: "depth", title: "Depth" },
                    { key: "ref", title: "Ref" },
                    { key: "state", title: "State" },
                    { key: "type", title: "Type" },
                    { key: "open", title: "Open" },
                    { key: "total", title: "Below" },
                    { key: "title", title: "Title", max: 100 },
                ],
                rows: data.nodes.map((node) => ({ ...node, open: node.rollup.open, total: node.rollup.total })),
            }),
        }),
        facets: defineFormatter<Facets>({
            text: (data) => [
                `projects: ${countsLine(data.projects)}`,
                `states: ${countsLine(data.states)}`,
                `types: ${countsLine(data.types)}`,
                `severities: ${countsLine(data.severities)}`,
                `tags: ${data.tags.map((row) => `${row.tag} ${row.count}`).join(", ") || "-"}`,
                `workers: ${data.workers.map((row) => `${row.worker} ${row.count}`).join(", ") || "-"}`,
                `assignees: ${countsLine(data.assignees)}`,
                `mentioned: ${countsLine(data.mentioned)}`,
            ],
        }),
        sessions: defineFormatter<SessionsResult>({
            text: (data) =>
                data.sessions.length === 0
                    ? ["(no sessions)"]
                    : [
                          ...data.sessions.map(sessionLine),
                          ...(data.truncated ? ["(more sessions; raise --limit)"] : []),
                      ],
            table: (data) => ({
                columns: [
                    { key: "live", title: "Live" },
                    { key: "title", title: "Title", max: 60 },
                    { key: "harness", title: "Harness" },
                    { key: "session", title: "Session" },
                    { key: "project", title: "Project" },
                    { key: "lastAt", title: "Last active" },
                    { key: "items", title: "Items" },
                ],
                rows: data.sessions.map((row) => ({
                    live: liveWord(row.live),
                    title: row.title ?? "",
                    harness: row.harnessLabel ?? row.harness,
                    session: row.sessionId,
                    project: row.project ?? "",
                    lastAt: minuteOf(row.lastAt),
                    items: row.items,
                })),
            }),
        }),
        triage: defineFormatter<TriageRow[]>({
            text: triageText,
            table: (rows) => ({
                columns: [
                    { key: "group", title: "Group" },
                    { key: "ref", title: "Ref" },
                    { key: "type", title: "Type" },
                    { key: "title", title: "Title", max: 100 },
                    { key: "where", title: "Where" },
                ],
                rows: rows.map((row) => ({ ...row })),
            }),
        }),
        context: defineFormatter<ContextResult>({
            text(data) {
                const lines = [`session ${data.session ?? "(none)"} (${data.harness})`];
                const current = Object.values(data.current);
                lines.push(
                    ...(current.length > 0
                        ? current.map((f) => factLine(f, view.explain === true))
                        : ["no current facts"])
                );

                if (view.explain && data.candidates.length > 0) {
                    lines.push("candidates:", ...data.candidates.map((f) => `  ${factLine(f, true)}`));
                }

                return lines;
            },
        }),
        config: defineFormatter<ConfigResult>({
            text(data) {
                const lines = [
                    `project ${data.project}`,
                    ...data.sources.map((s) => `  layer ${s.layer}: ${s.path ?? "?"}`),
                ];

                for (const row of data.rows) {
                    lines.push(`${row.type}:`);

                    for (const { field, resolved } of row.fields) {
                        const measure = resolved.value.measure ? `: ${resolved.value.measure}` : "";
                        lines.push(`  field ${field}: ${resolved.value.level} (from ${resolved.from})${measure}`);

                        if (view.explain) {
                            lines.push(
                                ...resolved.layers.map((l) => `      ${l.layer}: ${l.value ? l.value.level : "-"}`)
                            );
                        }
                    }

                    const roleRules = [
                        ...row.writes.map((entry) => ({ label: "write", ...entry })),
                        ...row.overrides.map((entry) => ({ label: "override", ...entry })),
                    ];

                    for (const { label, verb, resolved } of roleRules) {
                        lines.push(`  ${label} ${verb}: ${roleText(resolved.value)} (from ${resolved.from})`);

                        if (view.explain) {
                            lines.push(
                                ...resolved.layers.map(
                                    (l) => `      ${l.layer}: ${l.value === undefined ? "-" : roleText(l.value)}`
                                )
                            );
                        }
                    }
                }

                return lines;
            },
        }),
        configSet: defineFormatter<WorkResults["configSet"]>({
            text: (data) => [
                ...(data.changed.length === 0 ? ["No notification rules changed."] : []),
                ...data.changed.map(
                    (change) => `${change.path}: ${SafeJSON.stringify(change.from)} -> ${SafeJSON.stringify(change.to)}`
                ),
                `file ${data.file}`,
            ],
        }),
        spot: writeFormatter,
        add: assignFormatter,
        edit: assignFormatter,
        move: writeFormatter,
        link: writeFormatter,
        unlink: writeFormatter,
        accept: writeFormatter,
        unaccept: writeFormatter,
        claim: writeFormatter,
        release: writeFormatter,
        finish: writeFormatter,
        confirm: writeFormatter,
        drop: writeFormatter,
        comment: writeFormatter,
        commentEdit: writeFormatter,
        commentDelete: writeFormatter,
        proofEdit: writeFormatter,
        point: writeFormatter,
        unpoint: writeFormatter,
        watch: defineFormatter<WorkResults["watch"]>({
            text: (d) => [`${d.item}  ${d.watching ? "watching" : "not watching"}`],
        }),
        watching: defineFormatter<WorkResults["watching"]>({
            text: (d) => (d.items.length === 0 ? ["(watching nothing)"] : d.items),
        }),
        log: writeFormatter,
        handoff: writeFormatter,
        addMember: writeFormatter,
        reopen: defineFormatter<ReopenData>({
            text(data) {
                const lines = [`${data.item.id}  ${data.item.state}  ${data.item.title}`];

                if (data.receipt === null) {
                    lines.push("delivery: none (--deliver never)");
                    return lines;
                }

                const r = data.receipt;
                const to = r.to ? `${r.to.harness} ${r.to.sessionTitle ?? r.to.sessionId ?? "?"}` : "nobody";
                lines.push(
                    `delivery: ${r.outcome} to ${to}${r.route ? ` via ${r.route}` : ""}${r.target ? ` (${r.target})` : ""}`
                );
                return lines;
            },
        }),
        pair: defineFormatter<WorkResults["pair"]>({
            text: (d) => [
                `${d.pairing.item}  ${escapeTerminalControls(d.pairing.connector)}  ${escapeTerminalControls(d.pairing.remoteKey)}`,
                `push: ${d.push.pushed} pushed, ${d.push.held} held, ${d.push.failed} failed`,
            ],
        }),
        unpair: defineFormatter<WorkResults["unpair"]>({
            text: (d) => [d.removed ? "pairing removed" : "no such pairing"],
        }),
        pull: defineFormatter<WorkResults["pull"]>({
            text: (d) => [
                `made ${d.made.length}${d.made.length > 0 ? `: ${d.made.join(", ")}` : ""}`,
                `updated ${d.updated.length}${d.updated.length > 0 ? `: ${d.updated.join(", ")}` : ""}`,
                `drift ${d.drift.length}${d.drift.length > 0 ? `: ${d.drift.join(", ")}` : ""}`,
            ],
        }),
        sync: defineFormatter<WorkResults["sync"]>({
            text: (d) => syncLines(d),
        }),
        tags: defineFormatter<WorkResults["tags"]>({
            text: (d) =>
                d.tags.length === 0
                    ? ["(no tags)"]
                    : d.tags.map(
                          (t) =>
                              `${t.name}  ${t.usages} items (${t.open} open)${t.saved ? "  saved" : ""}${t.scope ? `  [${t.scope}]` : ""}${t.variants.length > 0 ? `  also ${t.variants.join(", ")}` : ""}`
                      ),
            table: (d) => ({
                columns: [
                    { key: "name", title: "Tag" },
                    { key: "saved", title: "Saved" },
                    { key: "usages", title: "Items" },
                    { key: "open", title: "Open" },
                    { key: "scope", title: "Scope" },
                    { key: "variants", title: "Other spellings" },
                ],
                rows: d.tags.map((t) => ({ ...t, variants: t.variants.join(", ") })),
            }),
        }),
        tagSet: defineFormatter<WorkResults["tagSet"]>({
            text: (d) => [
                `${d.tag.name}  ${d.tag.saved ? "saved" : "ad hoc"}${d.tag.color ? `  ${d.tag.color}` : ""}  ${d.tag.usages} items`,
            ],
        }),
        tagRename: defineFormatter<WorkResults["tagRename"]>({
            text: (d) => [`${d.merged ? "merged" : "renamed"} on ${d.items} items`],
        }),
        tagDelete: defineFormatter<WorkResults["tagDelete"]>({ text: (d) => [`removed from ${d.items} items`] }),
        uiGet: defineFormatter<WorkResults["uiGet"]>({
            text: (d) =>
                Object.entries(d.values).map(([key, entry]) =>
                    entry === null ? `${key}  (none)` : `${key}  rev ${entry.rev}  ${SafeJSON.stringify(entry.value)}`
                ),
        }),
        uiSet: defineFormatter<WorkResults["uiSet"]>({ text: (d) => [`rev ${d.rev}`] }),
        // Hosted mode (w_ht2rt8jm).
        about: defineFormatter<WorkResults["about"]>({
            text: (d) => [
                d.store.kind === "local" ? "store: local" : `store: ${escapeTerminalControls(d.store.url)}`,
                d.person === null
                    ? "person: none"
                    : `person: ${escapeTerminalControls(d.person.handle)} (${d.person.access})`,
                ...Object.entries(d.cannot).map(
                    ([capability, why]) => `cannot ${capability}: ${escapeTerminalControls(why)}`
                ),
                ...(Object.keys(d.refused).length > 0
                    ? [
                          `refused: ${Object.entries(d.refused)
                              .map(([method, code]) => `${method} (${code})`)
                              .join(", ")}`,
                      ]
                    : []),
            ],
        }),
        people: defineFormatter<WorkResults["people"]>({
            text: (d) => (d.people.length === 0 ? ["(no people)"] : d.people.map(personLine)),
            table: (d) => ({
                columns: [
                    { key: "id", title: "Id" },
                    { key: "handle", title: "Handle" },
                    { key: "name", title: "Name" },
                    { key: "access", title: "Access" },
                    { key: "revoked", title: "Revoked" },
                ],
                rows: d.people.map((person) => ({ ...person, revoked: person.revokedTs ?? "" })),
            }),
        }),
        peopleAdd: defineFormatter<WorkResults["peopleAdd"]>({ text: (d) => [personLine(d.person)] }),
        peopleSet: defineFormatter<WorkResults["peopleSet"]>({ text: (d) => [personLine(d.person)] }),
        connectorShow: defineFormatter<WorkResults["connectorShow"]>({ text: connectorShownLines }),
        connectorCheck: defineFormatter<WorkResults["connectorCheck"]>({
            text: (d) => [
                `${d.enabled ? "on" : "off"}  way ${d.way}  ${escapeTerminalControls(d.status)}`,
                ...(d.reached !== undefined ? [`reached: ${escapeTerminalControls(d.reached)}`] : []),
            ],
        }),
        connectorUse: defineFormatter<WorkResults["connectorUse"]>({ text: connectorShownLines }),
        outside: defineFormatter<WorkResults["outside"]>({
            text: (d) =>
                d.pairings.length === 0
                    ? ["(no pairings)"]
                    : d.pairings.map((row) =>
                          escapeTerminalControls(
                              `${row.connector} ${row.remoteKey}  ${row.problem ?? (row.remote === null ? "gone outside" : `${row.remote.state ?? row.remote.status ?? ""}  ${row.remote.title ?? ""}`)}${row.url !== undefined ? `  ${row.url}` : ""}`
                          )
                      ),
        }),
        myGet: defineFormatter<WorkResults["myGet"]>({
            text: (d) =>
                Object.entries(d.values).map(([key, entry]) =>
                    entry === null ? `${key}  (none)` : `${key}  rev ${entry.rev}  ${SafeJSON.stringify(entry.value)}`
                ),
        }),
        mySet: defineFormatter<WorkResults["mySet"]>({ text: (d) => [`rev ${d.rev}`] }),
        batch: defineFormatter<Reply<unknown>[]>({
            text: (replies) => replies.map((r, i) => `${i + 1}. ${r.verb}: ${r.ok ? "ok" : "failed"}`),
        }),
        trigger: writeFormatter,
        untrigger: writeFormatter,
        // Snooze (w_5ijkz4x5).
        snooze: writeFormatter,
        unsnooze: writeFormatter,
        // Outside blockers (w_v164gb6b).
        block: writeFormatter,
        unblock: writeFormatter,
        // Sprints (w_jdvvcrif).
        sprints: defineFormatter<WorkResults["sprints"]>({
            text: (d) => (d.sprints.length === 0 ? ["(no sprints)"] : d.sprints.map(sprintLine)),
        }),
        sprintSet: defineFormatter<WorkResults["sprintSet"]>({ text: (d) => [sprintLine(d.sprint)] }),
        sprintDelete: defineFormatter<WorkResults["sprintDelete"]>({
            text: (d) => [`deleted ${d.sprint.name} (${d.sprint.id}) of ${d.sprint.project}`],
        }),
        machineSet: defineFormatter<WorkResults["machineSet"]>({
            text: (d) => [
                `set machine.${d.path} to ${d.to === null ? "its default" : String(d.to)} (was ${d.from === null ? "the default" : String(d.from)}) in ${d.file}`,
            ],
        }),
        integrations: defineFormatter<IntegrationsResult>({
            text: ({ integrations }) =>
                integrations.length === 0 ? ["(no integrations)"] : integrations.flatMap(integrationText),
        }),
        readers: defineFormatter<ReadersResult>({
            text: ({ readers }) =>
                readers.map(({ reader, title, costs, note }) => {
                    const price = {
                        nothing: "costs nothing",
                        plan: "in your plan",
                        money: "COSTS MONEY for each call",
                    }[costs];
                    return `${title}  ${price}  ${SafeJSON.stringify(reader, { strict: true })}${note === null ? "" : `  ${note}`}`;
                }),
        }),
        integrationUse: defineFormatter<IntegrationUseResult>({
            text: ({ integration, file }) => [...integrationText(integration), `  saved in ${file}`],
        }),
        reply: defineFormatter<ReplyResult>({
            text: ({ text, place, out, dryRun }) =>
                dryRun || out === null
                    ? [
                          `would go out to ${escapeTerminalControls(place)}:`,
                          ...text.split("\n").map((line) => `> ${escapeTerminalControls(line)}`),
                      ]
                    : [outLine(out)],
        }),
        outbox: defineFormatter<OutboxResult>({
            text: ({ rows }) => (rows.length === 0 ? ["nothing went out, and nothing waits"] : rows.map(outLine)),
        }),
        agents: defineFormatter<AgentsResult>({
            text: ({ item, folder, agents, starts }) => [
                `${item} would start in ${folder ?? "no known checkout (name one with --folder)"}`,
                ...agents.flatMap(({ id, accounts }) => [
                    `${id}${accounts.length === 0 ? "  no account" : ""}`,
                    ...accounts.map(({ name, ready, why }) => `  ${ready ? "ready" : "not now"}  ${name}  ${why}`),
                ]),
                ...starts.map(startLine),
            ],
        }),
        startAgent: defineFormatter<StartAgentResult>({
            text: ({ dryRun, brief, start }) =>
                dryRun
                    ? [
                          `would start ${start.agent} (${start.account}) in ${start.folder} with:`,
                          ...brief.split("\n").map((line) => `> ${escapeTerminalControls(line)}`),
                      ]
                    : [startLine(start)],
        }),
        outboxRun: defineFormatter<OutboxResult>({
            text: ({ rows }) => (rows.length === 0 ? ["nothing to send"] : rows.map(outLine)),
        }),
        intakeRun: defineFormatter<IntakeRunResult>({ text: intakeText }),
        intakeInstall: defineFormatter<TriggersTaskView>({
            text: ({ task, installed, every, command }) => [
                `the daemon task ${task} ${installed ? "runs" : "is not installed; an install runs"} the intake ${every ?? ""}`,
                `  ${command ?? ""}`,
            ],
        }),
        intakeUninstall: defineFormatter<{ task: string; installed: boolean; removed: boolean }>({
            text: ({ task, installed, removed }) => [
                removed
                    ? `removed the daemon task ${task}; nothing reads by itself until an install`
                    : `the daemon task ${task} is ${installed ? "installed; an uninstall removes it" : "not installed"}`,
            ],
        }),
        routines: defineFormatter<RoutinesResult>({ text: ({ routines }) => routines.flatMap(routineText) }),
        routineSet: defineFormatter<RoutineSetResult>({
            text: ({ routine, file }) => [...routineText(routine), `  saved in ${file}`],
        }),
        routinesRun: defineFormatter<RoutinesRunResult>({ text: routinesRunText }),
        routinesInstall: defineFormatter<TriggersTaskView>({
            text: ({ task, installed, every, command }) => [
                `the daemon task ${task} ${installed ? "runs" : "is not installed; an install runs"} the routines ${every ?? ""}`,
                `  ${command ?? ""}`,
            ],
        }),
        routinesUninstall: defineFormatter<{ task: string; installed: boolean; removed: boolean }>({
            text: ({ task, installed, removed }) => [
                removed
                    ? `removed the daemon task ${task}; nothing is told by itself until an install`
                    : `the daemon task ${task} is ${installed ? "installed; an uninstall removes it" : "not installed"}`,
            ],
        }),
        triggersInstall: triggersTaskFormatter,
        triggersUninstall: triggersUninstallFormatter,
        triggers: defineFormatter<TriggersResult>({
            text: triggersText,
            table: (d) => ({
                columns: [
                    { key: "item", title: "Item" },
                    { key: "trigger", title: "Trigger" },
                    { key: "label", title: "Watches", max: 60 },
                    { key: "effect", title: "Then" },
                    { key: "last", title: "Last check" },
                    { key: "error", title: "Last error", max: 60 },
                    { key: "title", title: "Title", max: 60 },
                ],
                rows: d.rows.map((row) => ({
                    item: row.item,
                    trigger: row.def.id,
                    label: row.label,
                    effect: row.def.effect,
                    last: row.state.lastCheckTs === null ? "never" : minuteOf(row.state.lastCheckTs),
                    error: row.state.lastError ?? "",
                    title: row.title,
                })),
            }),
        }),
        triggersRun: defineFormatter<TriggerRunReport>({ text: triggerRunText }),
    };
}
