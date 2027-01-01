/** The five methods of the integrations: what each door calls, and what it answers. */
import { randomUUID } from "node:crypto";
import { errorMessage } from "@genesiscz/utils/error-message";
import {
    workIntakeInstallCommand,
    workIntegrationUseCommand,
    workTriggersInstallCommand,
} from "@genesiscz/utils/genesis-tools/tools/work";
import { logger } from "@genesiscz/utils/logger";
import {
    type Diagnostic,
    errorDiagnostic,
    failReply,
    infoDiagnostic,
    okReply,
    type Reply,
    warningDiagnostic,
} from "@genesiscz/utils/output/reply";
import type { JsonDocument } from "@genesiscz/utils/storage/locked-document";
import { type WorkContext, write } from "../service";
import { itemOfEntry } from "../store/decide";
import { sqlView } from "../store/view";
import type { TriggerTask, TriggerTaskRemoval } from "../triggers/types";
import { type IntakeReport, intakeActor, runIntake } from "./run";
import { configOf, type IntegrationChange, type IntegrationsFile, type ReadConfig, withChange } from "./settings";
import type {
    IntakeRunResult,
    IntegrationConfig,
    IntegrationRow,
    IntegrationsResult,
    IntegrationUseResult,
} from "./shapes";
import { intakeStore } from "./state";
import type { Integration } from "./types";

/** What the machine gives: the table, the owner's file, and the daemon task. */
export interface IntegrationPort {
    table(): readonly Integration[];
    document(): JsonDocument<IntegrationsFile>;
    /** False for a project whose items are on a server store. */
    isLocal(project: string): boolean;
    /** The daemon task "work-intake" is registered; null when the daemon config cannot be read. */
    scheduled(): Promise<boolean | null>;
    install(options: { dryRun: boolean }): Promise<TriggerTask>;
    uninstall(options: { dryRun: boolean }): Promise<TriggerTaskRemoval>;
}

/**
 * Which integrations the owner turned off, for a triggers run. A door without integrations knows none. A file that does
 * not read counts as all off, because it may be the owner's "off" that does not read.
 */
export function integrationOff(port: IntegrationPort | undefined): (id: string) => boolean {
    if (port === undefined) {
        return () => false;
    }

    // Read on each ask: the owner can turn one off while a triggers run waits for an answer from outside.
    return (id) => {
        try {
            return configOf(port.document().read(), id).config?.enabled !== true;
        } catch (error) {
            logger.warn({ error }, "work triggers: the integrations file does not read");
            return true;
        }
    };
}

/** One run stops after this many pages, and the next one goes on from there. */
const PAGES = 40;
const PAGE_SIZE = 25;
/**
 * One run over all integrations: a new one starts every five minutes, and the daemon ends it after two. Nothing starts in
 * the second half, so a slow source does not leave the one behind it a few seconds to fail in.
 */
const RUN_LIMIT_MS = 100_000;

interface Ask {
    ctx: WorkContext;
    dryRun: boolean;
}

function missing<T>(verb: string): Reply<T> {
    return failReply(verb, [
        errorDiagnostic(
            "INTEGRATIONS_MISSING",
            "This door has no integrations; the work CLI and the MCP tools of a Mac do."
        ),
    ]);
}

function unknown<T>(verb: string, port: IntegrationPort, id: string): Reply<T> {
    const names = port.table().map((one) => one.id);
    return failReply(verb, [
        errorDiagnostic("NOT_FOUND", `No integration ${id}. There is: ${names.join(", ")}.`, "integration"),
    ]);
}

/** The file, or the refusal that names it: a file that does not read turns nothing off in silence. */
function readFile<T>(verb: string, port: IntegrationPort): { file: IntegrationsFile } | { refused: Reply<T> } {
    const document = port.document();

    try {
        return { file: document.read() };
    } catch (error) {
        const message = `${document.path} does not read: ${errorMessage(error)}`;
        return { refused: failReply(verb, [errorDiagnostic("INTEGRATIONS_UNREADABLE", message)]) };
    }
}

function rowOf(
    integration: Integration,
    { config, problem }: ReadConfig,
    { db }: Pick<WorkContext, "db">
): IntegrationRow {
    const state = intakeStore(db).peek(integration.id);
    return {
        id: integration.id,
        label: integration.label,
        privacy: integration.privacy,
        enabled: config?.enabled ?? false,
        project: config?.project ?? null,
        from: config?.from ?? null,
        scopes: config?.scopes ?? {},
        watches: Object.keys(integration.evidence).length > 0,
        settings: config?.settings ?? {},
        lastRun: state.lastRun?.toISOString() ?? null,
        outcome: state.outcome,
        problem: problem ?? state.problem,
        failures: state.failures,
        since: state.since,
        lastRead: state.lastRead,
    };
}

/** An integration that is on with no task looks like one that finds nothing, so every answer says it. */
function taskNote(on: boolean, scheduled: boolean | null) {
    return on && scheduled === false
        ? [
              {
                  diagnostic: warningDiagnostic(
                      "INTAKE_NOT_SCHEDULED",
                      "It is on, but no daemon task is installed, so nothing reads by itself."
                  ),
                  next: {
                      do: `install the task (${workIntakeInstallCommand()})`,
                      call: { method: "intakeInstall", params: {} },
                  },
              },
          ]
        : [];
}

/** An integration arms a trigger that ends its item, and only the task of the triggers looks at it. */
async function triggerNote(watching: boolean, { ports }: Pick<WorkContext, "ports">) {
    if (!watching || (await ports.triggers?.scheduled()) !== false) {
        return [];
    }

    return [
        {
            diagnostic: warningDiagnostic(
                "TRIGGERS_NOT_SCHEDULED",
                "No daemon task runs the triggers, so what you answer or close outside does not end its item by itself."
            ),
            next: {
                do: `install the task (${workTriggersInstallCommand()})`,
                call: { method: "triggersInstall", params: {} },
            },
        },
    ];
}

function withNotes(notes: ReturnType<typeof taskNote>) {
    return notes.length > 0
        ? { diagnostics: notes.map(({ diagnostic }) => diagnostic), next: notes.map(({ next }) => next) }
        : {};
}

export async function integrations({ ctx }: Ask): Promise<Reply<IntegrationsResult>> {
    const port = ctx.ports.integrations;

    if (port === undefined) {
        return missing("integrations");
    }

    const read = readFile<IntegrationsResult>("integrations", port);

    if ("refused" in read) {
        return read.refused;
    }

    const rows = port.table().map((one) => rowOf(one, configOf(read.file, one.id), ctx));
    const scheduled = await port.scheduled();
    const on = rows.some(({ enabled }) => enabled);
    const watching = rows.some(({ enabled, watches }) => enabled && watches);
    const notes = [...taskNote(on, scheduled), ...(await triggerNote(watching, ctx))];
    return okReply("integrations", { scheduled, integrations: rows }, withNotes(notes));
}

export async function integrationUse(
    { integration: id, ...change }: IntegrationChange & { integration: string },
    { ctx, dryRun }: Ask
): Promise<Reply<IntegrationUseResult>> {
    const verb = "integrationUse";
    const port = ctx.ports.integrations;

    if (port === undefined) {
        return missing(verb);
    }

    const integration = port.table().find((one) => one.id === id);

    if (integration === undefined) {
        return unknown(verb, port, id);
    }

    const only = Object.entries(change).filter(([, value]) => value !== undefined);
    const turnsOff = change.enabled === false && only.length === 1;

    // What may be read is the owner's say. An agent acts on his words, and the file keeps them.
    if (ctx.actor.kind === "agent" && !turnsOff && !dryRun && !ctx.ownerSaid?.trim()) {
        const message =
            'Only the owner says what an integration may read. Ask him, then repeat with --owner-said "<his words>" (MCP: ownerSaid).';
        return failReply(verb, [errorDiagnostic("OWNER_REQUIRED", message)]);
    }

    const document = port.document();
    const now = new Date(ctx.now?.() ?? Date.now());

    const refuse = (code: string, message: string, field?: string) => ({
        refused: errorDiagnostic(code, message, field),
    });

    /** The new section, or why there is none. It is asked again under the lock of the write. */
    const next = (file: IntegrationsFile): { changed: IntegrationConfig } | { refused: Diagnostic } => {
        const { config, problem } = configOf(file, id);

        if (problem !== null) {
            return refuse("SECTION_UNREADABLE", `The section ${id} of ${document.path} does not parse: ${problem}`);
        }

        const changed = withChange(config, change, now, ctx.ownerSaid?.trim() || null);

        if (changed === null) {
            const command = workIntegrationUseCommand(id, "--project <project>");
            return refuse("PROJECT_REQUIRED", `Name the project that takes its items: ${command}`, "project");
        }

        // To turn it off is always possible: what stops a read from working must not keep it on.
        if (turnsOff && config !== null) {
            return { changed };
        }

        if (!port.isLocal(changed.project)) {
            return refuse(
                "PROJECT_NOT_HERE",
                `The items of ${changed.project} are on a server, and an intake files only on this Mac.`,
                "project"
            );
        }

        const wrong = integration.settingsProblem(changed.settings);
        return wrong === null ? { changed } : refuse("BAD_SETTINGS", wrong, "settings");
    };

    try {
        const outcome = dryRun
            ? next(document.read())
            : await document.update<ReturnType<typeof next>>((file) => {
                  const made = next(file);

                  if (!("changed" in made)) {
                      return { keep: made };
                  }

                  const integrations = { ...file.integrations, [id]: made.changed };
                  return { write: { ...file, integrations }, result: made };
              });

        if (!("changed" in outcome)) {
            return failReply(verb, [outcome.refused]);
        }

        const row = rowOf(integration, { config: outcome.changed, problem: null }, ctx);
        const notes = [
            ...taskNote(row.enabled, await port.scheduled()),
            ...(await triggerNote(row.enabled && row.watches, ctx)),
        ];
        return okReply(
            verb,
            { integration: row, file: document.path },
            { ...withNotes(notes), ...(dryRun ? { dryRun } : {}) }
        );
    } catch (error) {
        const message = `${document.path} could not be changed: ${errorMessage(error)}`;
        return failReply(verb, [errorDiagnostic("INTEGRATIONS_UNREADABLE", message)]);
    }
}

function reportOf({ preview, fix, ...report }: IntakeReport): IntakeRunResult["reports"][number] {
    return {
        ...report,
        fix: fix === null ? null : { command: fix.command, sentence: fix.sentence },
        preview: preview.map(({ title, project, origin, waitsFor }) => ({
            title,
            project,
            place: origin.place,
            at: origin.at,
            ...(waitsFor !== undefined ? { waitsFor } : {}),
        })),
    };
}

export async function intakeRun(
    ask: { integration?: string; since?: string; force?: boolean },
    { ctx, dryRun, limitMs = RUN_LIMIT_MS }: Ask & { limitMs?: number }
): Promise<Reply<IntakeRunResult>> {
    const verb = "intakeRun";
    const port = ctx.ports.integrations;

    if (port === undefined) {
        return missing(verb);
    }

    const chosen = port.table().filter((one) => ask.integration === undefined || one.id === ask.integration);

    if (ask.integration !== undefined && chosen.length === 0) {
        return unknown(verb, port, ask.integration);
    }

    if (ask.since !== undefined && ask.integration === undefined) {
        return failReply(verb, [
            errorDiagnostic(
                "INTEGRATION_REQUIRED",
                "--since reads one integration again: name it with --integration.",
                "integration"
            ),
        ]);
    }

    const read = readFile<IntakeRunResult>(verb, port);

    if ("refused" in read) {
        return read.refused;
    }

    const view = sqlView(ctx.db);
    const store = intakeStore(ctx.db);
    const signal = AbortSignal.timeout(limitMs);
    const began = performance.now();
    const reports: IntakeRunResult["reports"] = [];
    const left: string[] = [];
    // The one that waits the longest goes first, so what this run leaves is the first of the next one.
    const lastRun = ({ id }: Integration) => store.peek(id).lastRun?.getTime() ?? 0;

    for (const integration of chosen.toSorted((a, b) => lastRun(a) - lastRun(b))) {
        if (performance.now() - began > limitMs / 2) {
            left.push(integration.label);
            continue;
        }

        const { config, problem } = configOf(read.file, integration.id);
        const writer: WorkContext = { ...ctx, actor: intakeActor(integration.id) };
        const report = await runIntake(
            integration,
            {
                store,
                config,
                isLocal: (project) => port.isLocal(project),
                holds: (entry) => itemOfEntry(integration.id, entry, view) !== null,
                async takeIn(command) {
                    const reply = await write(writer, command);

                    if (!reply.ok) {
                        throw new Error(reply.diagnostics.map(({ message }) => message).join("; "));
                    }

                    const made = store.made(reply.data.changes);
                    return { made, known: command.entries.length - made };
                },
                owner: randomUUID(),
                now: () => new Date(ctx.now?.() ?? Date.now()),
            },
            {
                since: ask.since ?? null,
                force: ask.force === true || ask.since !== undefined,
                dryRun,
                signal,
                pages: PAGES,
                limit: PAGE_SIZE,
            }
        );
        reports.push(reportOf(problem === null ? report : { ...report, outcome: "blocked", problem }));
    }

    const failed = reports.filter(({ outcome }) => outcome === "failed");

    // A run that failed is no answer: the daemon and a script see it by the exit code. The counts stay in the store.
    if (failed.length > 0) {
        return failReply(
            verb,
            reports.map(({ integration, outcome, problem, made }) =>
                outcome === "failed"
                    ? errorDiagnostic(
                          "INTAKE_FAILED",
                          `${integration}: ${problem ?? "failed"} (${made} filed before it)`
                      )
                    : infoDiagnostic("INTAKE_REPORT", `${integration}: ${outcome}, ${made} filed`)
            )
        );
    }

    const late = infoDiagnostic(
        "INTAKE_LATER",
        `The time of this run is used. The next one reads: ${left.join(", ")}.`
    );
    return okReply(
        verb,
        { dryRun, reports },
        { ...(dryRun ? { dryRun } : {}), ...(left.length > 0 ? { diagnostics: [late] } : {}) }
    );
}

export async function intakeInstall({ ctx, dryRun }: Ask): Promise<Reply<TriggerTask & { installed: boolean }>> {
    const port = ctx.ports.integrations;

    if (port === undefined) {
        return missing("intakeInstall");
    }

    try {
        const task = await port.install({ dryRun });
        const installed = dryRun ? (await port.scheduled()) === true : true;
        return okReply("intakeInstall", { ...task, installed }, dryRun ? { dryRun } : {});
    } catch (error) {
        return failReply("intakeInstall", [notWritten(error)]);
    }
}

export async function intakeUninstall({
    ctx,
    dryRun,
}: Ask): Promise<Reply<TriggerTaskRemoval & { installed: boolean }>> {
    const port = ctx.ports.integrations;

    if (port === undefined) {
        return missing("intakeUninstall");
    }

    try {
        const removal = await port.uninstall({ dryRun });
        const installed = dryRun ? (await port.scheduled()) === true : false;
        return okReply("intakeUninstall", { ...removal, installed }, dryRun ? { dryRun } : {});
    } catch (error) {
        return failReply("intakeUninstall", [notWritten(error)]);
    }
}

const notWritten = (error: unknown) =>
    errorDiagnostic("DAEMON_CONFIG_FAILED", `The daemon config could not be written: ${errorMessage(error)}`);
