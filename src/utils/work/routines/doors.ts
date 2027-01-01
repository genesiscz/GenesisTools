/** The five methods of the routines: what each door calls, and what it answers. */
import { errorMessage } from "@genesiscz/utils/error-message";
import { workRoutineSetCommand, workRoutinesInstallCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import {
    type Diagnostic,
    errorDiagnostic,
    failReply,
    okReply,
    type Reply,
    warningDiagnostic,
} from "@genesiscz/utils/output/reply";
import type { JsonDocument } from "@genesiscz/utils/storage/locked-document";
import { z } from "zod";
import type { IntegrationsFile } from "../integrations/settings";
import type { WorkContext } from "../service";
import type { TriggerTask, TriggerTaskRemoval } from "../triggers/types";
import type { BusyReader } from "../week/doors";
import { type DeliveryTable, lastRunOf, type RoutineDeps, runRoutines } from "./run";
import {
    DEFAULT_ROUTINES,
    type Routine,
    type RoutineRow,
    type RoutineSetResult,
    type RoutinesResult,
    type RoutinesRunResult,
    type RoutineTarget,
    routineSchema,
} from "./shapes";

/** What the machine gives: the owner's file, the targets, the calendar and the daemon task. */
export interface RoutinePort {
    document(): JsonDocument<IntegrationsFile>;
    deliver: DeliveryTable;
    meetings: RoutineDeps["meetings"];
    link: RoutineDeps["link"];
    page?: RoutineDeps["page"];
    /** The events of the calendar between two times, for the week plan. */
    busy?: BusyReader;
    /** The daemon task "work-routines" is registered; null when the daemon config cannot be read. */
    scheduled(): Promise<boolean | null>;
    install(options: { dryRun: boolean }): Promise<TriggerTask>;
    uninstall(options: { dryRun: boolean }): Promise<TriggerTaskRemoval>;
}

export interface RoutineChange {
    label?: string;
    enabled?: boolean;
    at?: string;
    days?: number[];
    minutesBefore?: number;
    reads?: string[];
    deliver?: RoutineTarget[];
}

interface Ask {
    ctx: WorkContext;
    dryRun: boolean;
}

interface Section {
    routine: Routine | null;
    problem: string | null;
}

function missing<T>(verb: string): Reply<T> {
    const message = "This door has no routines; the work CLI and the MCP tools of a Mac do.";
    return failReply(verb, [errorDiagnostic("ROUTINES_MISSING", message)]);
}

/** The offered routines, with every row of the file laid over them. A row that does not parse is off, and says why. */
export function sectionsOf(file: IntegrationsFile): Map<string, Section> {
    const sections = new Map<string, Section>(
        Object.entries(DEFAULT_ROUTINES).map(([id, routine]) => [id, { routine, problem: null }])
    );

    for (const [id, raw] of Object.entries(file.routines ?? {})) {
        const parsed = routineSchema.safeParse(raw);
        sections.set(
            id,
            parsed.success
                ? { routine: parsed.data, problem: null }
                : { routine: null, problem: z.prettifyError(parsed.error) }
        );
    }

    return sections;
}

function rowOf(id: string, { routine, problem }: Section, { db }: Pick<WorkContext, "db">): RoutineRow {
    const last = lastRunOf(db, id);
    const when = routine?.when;
    // A process that died in the middle: nobody knows whether it arrived, so no code tells it again.
    const stopped = last?.outcome === "telling" ? "It stopped while it told; look whether it arrived." : null;
    return {
        id,
        label: routine?.label ?? id,
        enabled: routine?.enabled ?? false,
        at: when?.kind === "clock" ? when.at : null,
        days: when?.kind === "clock" ? (when.days ?? null) : null,
        minutesBefore: when?.kind === "meeting" ? when.minutesBefore : null,
        reads: routine?.reads ?? [],
        deliver: routine?.deliver ?? [],
        lastRun: last?.ts ?? null,
        outcome: last?.outcome ?? null,
        problem: problem ?? last?.problem ?? stopped,
    };
}

/** A routine that is on with no task looks like one that has nothing to tell, so every answer says it. */
function taskNote(on: boolean, scheduled: boolean | null) {
    return on && scheduled === false
        ? {
              diagnostics: [
                  warningDiagnostic(
                      "ROUTINES_NOT_SCHEDULED",
                      "It is on, but no daemon task is installed, so nothing is told by itself."
                  ),
              ],
              next: [
                  {
                      do: `install the task (${workRoutinesInstallCommand()})`,
                      call: { method: "routinesInstall", params: {} },
                  },
              ],
          }
        : {};
}

const unreadable = (document: JsonDocument<IntegrationsFile>, error: unknown) =>
    errorDiagnostic("INTEGRATIONS_UNREADABLE", `${document.path} does not read: ${errorMessage(error)}`);

export async function routines({ ctx }: Ask): Promise<Reply<RoutinesResult>> {
    const port = ctx.ports.routines;

    if (port === undefined) {
        return missing("routines");
    }

    const document = port.document();

    try {
        const rows = [...sectionsOf(document.read())].map(([id, section]) => rowOf(id, section, ctx));
        const scheduled = await port.scheduled();
        const note = taskNote(
            rows.some(({ enabled }) => enabled),
            scheduled
        );
        return okReply("routines", { scheduled, routines: rows }, note);
    } catch (error) {
        return failReply("routines", [unreadable(document, error)]);
    }
}

/** The routine after a change, or the words that say what is missing. */
export function changedRoutine(
    held: Routine | null,
    { at, days, minutesBefore, ...plain }: RoutineChange,
    said: { words: string; at: string } | null
): { routine: Routine } | { problem: string } {
    const clocked = at !== undefined || days !== undefined;

    if (clocked && minutesBefore !== undefined) {
        return { problem: "A routine has a time of the day, or it comes before a meeting. Give one of the two." };
    }

    const clock = held?.when.kind === "clock" ? held.when : undefined;
    const when = clocked
        ? { ...clock, kind: "clock", ...(at !== undefined ? { at } : {}), ...(days !== undefined ? { days } : {}) }
        : minutesBefore !== undefined
          ? { kind: "meeting", minutesBefore }
          : held?.when;

    if (held === null && (plain.label === undefined || when === undefined || plain.reads === undefined)) {
        return { problem: "A new routine needs a label, a time (at) or minutesBefore, and what it reads." };
    }

    const given = Object.fromEntries(Object.entries(plain).filter(([, value]) => value !== undefined));
    const parsed = routineSchema.safeParse({
        deliver: ["inbox"],
        ...held,
        ...given,
        when,
        ...(said !== null ? { ownerSaid: said } : {}),
    });
    return parsed.success ? { routine: parsed.data } : { problem: z.prettifyError(parsed.error) };
}

export async function routineSet(
    { routine: id, ...change }: RoutineChange & { routine: string },
    { ctx, dryRun }: Ask
): Promise<Reply<RoutineSetResult>> {
    const verb = "routineSet";
    const port = ctx.ports.routines;

    if (port === undefined) {
        return missing(verb);
    }

    const only = Object.entries(change).filter(([, value]) => value !== undefined);
    const turnsOff = change.enabled === false && only.length === 1;
    const words = ctx.ownerSaid?.trim() || null;

    // It speaks to the owner, and a phone or a chat carries item titles off this Mac: both are his say.
    if (ctx.actor.kind === "agent" && !turnsOff && !dryRun && words === null) {
        const message =
            'Only the owner says what is told to him, when and where. Ask him, then repeat with --owner-said "<his words>" (MCP: ownerSaid).';
        return failReply(verb, [errorDiagnostic("OWNER_REQUIRED", message)]);
    }

    const document = port.document();
    const now = ctx.now?.() ?? new Date().toISOString();
    const next = (file: IntegrationsFile): { routine: Routine } | { refused: Diagnostic } => {
        const section = sectionsOf(file).get(id) ?? { routine: null, problem: null };

        if (section.problem !== null) {
            const message = `The routine ${id} of ${document.path} does not parse: ${section.problem}`;
            return { refused: errorDiagnostic("SECTION_UNREADABLE", message) };
        }

        const made = changedRoutine(section.routine, change, words === null ? null : { words, at: now });
        return "problem" in made ? { refused: errorDiagnostic("BAD_ROUTINE", made.problem) } : made;
    };

    try {
        const outcome = dryRun
            ? next(document.read())
            : await document.update<ReturnType<typeof next>>((file) => {
                  const made = next(file);

                  if (!("routine" in made)) {
                      return { keep: made };
                  }

                  return { write: { ...file, routines: { ...file.routines, [id]: made.routine } }, result: made };
              });

        if (!("routine" in outcome)) {
            return failReply(verb, [outcome.refused]);
        }

        const row = rowOf(id, { routine: outcome.routine, problem: null }, ctx);
        const note = taskNote(row.enabled, await port.scheduled());
        return okReply(verb, { routine: row, file: document.path }, { ...note, ...(dryRun ? { dryRun } : {}) });
    } catch (error) {
        return failReply(verb, [unreadable(document, error)]);
    }
}

export async function routinesRun(
    ask: { routine?: string },
    { ctx, dryRun, weekDays }: Ask & { weekDays?: readonly number[] }
): Promise<Reply<RoutinesRunResult>> {
    const verb = "routinesRun";
    const port = ctx.ports.routines;

    if (port === undefined) {
        return missing(verb);
    }

    const document = port.document();
    let sections: Map<string, Section>;

    try {
        sections = sectionsOf(document.read());
    } catch (error) {
        return failReply(verb, [unreadable(document, error)]);
    }

    const only = ask.routine ?? null;

    if (only !== null && sections.get(only)?.routine == null) {
        const names = [...sections.keys()].join(", ");
        const message = `No routine ${only} that reads. There is: ${names}. Make one: ${workRoutineSetCommand(only, "--label <text> --at <HH:MM> --reads <list>")}`;
        return failReply(verb, [errorDiagnostic("NOT_FOUND", message, "routine")]);
    }

    // To tell one that is off reaches him, maybe on his phone, which is the same as to turn it on for once.
    const off = only !== null && sections.get(only)?.routine?.enabled !== true;

    if (off && !dryRun && ctx.actor.kind === "agent" && !ctx.ownerSaid?.trim()) {
        const message = `The routine ${only} is off, so only the owner has it told. Ask him, then repeat with --owner-said "<his words>" (MCP: ownerSaid), or look at it with --dry-run.`;
        return failReply(verb, [errorDiagnostic("OWNER_REQUIRED", message)]);
    }

    const reports = await runRoutines(
        {
            db: ctx.db,
            now: new Date(ctx.now?.() ?? Date.now()),
            routines: Object.fromEntries(
                [...sections].flatMap(([id, { routine }]) => (routine === null ? [] : [[id, routine]]))
            ),
            deliver: port.deliver,
            meetings: port.meetings,
            link: port.link,
            page: port.page,
            ...(weekDays === undefined ? {} : { weekDays }),
        },
        { only, dryRun }
    );
    const failed = reports.filter(({ outcome }) => outcome === "failed");

    // The daemon and a script see a telling that arrived nowhere by the exit code.
    return failed.length > 0
        ? failReply(
              verb,
              failed.map(({ routine, problem }) =>
                  errorDiagnostic("ROUTINE_FAILED", `${routine}: ${problem ?? "it arrived nowhere"}`)
              )
          )
        : okReply(verb, { dryRun, reports }, dryRun ? { dryRun } : {});
}

const notWritten = (error: unknown) =>
    errorDiagnostic("DAEMON_CONFIG_FAILED", `The daemon config could not be written: ${errorMessage(error)}`);

export async function routinesInstall({ ctx, dryRun }: Ask): Promise<Reply<TriggerTask & { installed: boolean }>> {
    const port = ctx.ports.routines;

    if (port === undefined) {
        return missing("routinesInstall");
    }

    try {
        const task = await port.install({ dryRun });
        const installed = dryRun ? (await port.scheduled()) === true : true;
        return okReply("routinesInstall", { ...task, installed }, dryRun ? { dryRun } : {});
    } catch (error) {
        return failReply("routinesInstall", [notWritten(error)]);
    }
}

export async function routinesUninstall({
    ctx,
    dryRun,
}: Ask): Promise<Reply<TriggerTaskRemoval & { installed: boolean }>> {
    const port = ctx.ports.routines;

    if (port === undefined) {
        return missing("routinesUninstall");
    }

    try {
        const removal = await port.uninstall({ dryRun });
        const installed = dryRun ? (await port.scheduled()) === true : false;
        return okReply("routinesUninstall", { ...removal, installed }, dryRun ? { dryRun } : {});
    } catch (error) {
        return failReply("routinesUninstall", [notWritten(error)]);
    }
}
