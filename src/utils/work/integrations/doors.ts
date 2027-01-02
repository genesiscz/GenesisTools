/** The methods of the integrations and of the outbox: what each door calls, and what it answers. */
import { randomUUID } from "node:crypto";
import { formatLocalDate } from "@genesiscz/utils/date";
import { errorMessage } from "@genesiscz/utils/error-message";
import {
    workIntakeInstallCommand,
    workIntakeRunCommand,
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
import { pageOf } from "../started-by";
import { itemOfEntry } from "../store/decide";
import { sqlView } from "../store/view";
import type { TriggerTask, TriggerTaskRemoval } from "../triggers/types";
import { COMMENT } from "./comment";
import type { JudgeCall } from "./judge";
import {
    checkOut,
    type OutboxCall,
    type OutboxDeps,
    type OutboxPerson,
    type OutboxRefusal,
    outboxRows,
    type Refused,
    runOutbox,
    sendOut,
} from "./outbox";
import { type IntakeReport, intakeActor, runIntake } from "./run";
import {
    configOf,
    type IntegrationChange,
    type IntegrationsFile,
    type ReadConfig,
    readerOf,
    withChange,
} from "./settings";
import {
    aiSchema,
    type IntakeRunResult,
    type IntegrationConfig,
    type IntegrationRow,
    type IntegrationsResult,
    type IntegrationUseResult,
    type OutboxResult,
    type OutboxRow,
    type Reader,
    type ReaderOption,
    type ReadersResult,
    type ReplyResult,
} from "./shapes";
import { intakeStore } from "./state";
import type { Integration } from "./types";

/** The models that this Mac can ask. */
export interface ReaderPort {
    call: JudgeCall;
    /** Why this choice cannot read, in words; null when it can. */
    problem(reader: Reader): Promise<string | null>;
    options(): Promise<ReaderOption[]>;
    /** What the owner wrote about himself and lets a model read; "" for nothing. */
    notes(): Promise<string>;
}

/** What the machine gives: the table, the owner's file, and the daemon task. */
export interface IntegrationPort {
    table(): readonly Integration[];
    document(): JsonDocument<IntegrationsFile>;
    /** Who says yes to a text that goes out; null in a sandbox home, which sends nothing. */
    person(): OutboxPerson | null;
    /** null in a home with no model. */
    readers(): ReaderPort | null;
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

    try {
        const file = port.document().read();
        return (id) => configOf(file, id).config?.enabled !== true;
    } catch (error) {
        logger.warn({ error }, "work triggers: the integrations file does not read");
        return () => true;
    }
}

/** One run stops after this many pages, and the next one goes on from there. */
const PAGES = 40;
/** At the end of `--rest` stands the last thing or the limit of a day, not a number of pages. */
const REST_PAGES = 10_000;
const PAGE_SIZE = 25;
/**
 * One run of the task, over all integrations: a new one starts every five minutes. The daemon waits longer than this,
 * for the window of the vault. Nothing starts in the second half, so a slow source never leaves the one behind it a few
 * seconds to fail in.
 */
export const RUN_LIMIT_MS = 100_000;
/** A person waits for it. The lease is renewed with every page. */
const REST_LIMIT_MS = 15 * 60_000;
const SEND_LIMIT_MS = 30_000;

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
    { db, now }: Pick<WorkContext, "db" | "now">
): IntegrationRow {
    const store = intakeStore(db);
    const state = store.peek(integration.id);
    const work = integration.reads?.ai ?? null;
    const ai = config?.ai ?? aiSchema.parse({});
    const today = formatLocalDate(new Date(now?.() ?? Date.now()));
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
        actions: Object.entries(integration.actions).map(([id, { title }]) => ({
            id,
            title,
            level: config?.approvals[id] ?? "ask",
        })),
        ai:
            work === null
                ? null
                : {
                      reader: readerOf(work, ai),
                      chosen: ai.reader !== undefined,
                      does: work.does,
                      callsPerDay: ai.callsPerDay,
                      today: store.judgeCalls(integration.id, today),
                      about: ai.about,
                      notes: ai.notes,
                  },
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

export async function readers({ ctx }: Ask): Promise<Reply<ReadersResult>> {
    const port = ctx.ports.integrations;
    return port === undefined
        ? missing("readers")
        : okReply("readers", { readers: (await port.readers()?.options()) ?? [] });
}

/** The ids behind the names that are new, or why they cannot be named. Names that are paths have none. */
async function placesOf(
    { id, label, reads }: Integration,
    scopes: readonly string[],
    db: WorkContext["db"]
): Promise<{ learnt: ReadonlyMap<string, string> } | { refused: Diagnostic }> {
    const bound = new Map(Object.entries(intakeStore(db).peek(id).bound));
    const names = new Set(scopes.filter((name) => !bound.has(name)));

    if (reads === null || reads.idsOf === null || names.size === 0) {
        return { learnt: new Map() };
    }

    const learnt = await reads.idsOf({ names, bound });

    if ("kind" in learnt) {
        const { reason, fix } = learnt;
        const help = fix === null ? "" : ` ${fix.sentence} ${fix.command}`;
        return { refused: errorDiagnostic("PLACES_UNREADABLE", `${reason}${help}`, "scopes") };
    }

    const strange = [...names].filter((name) => !learnt.has(name));
    const look = workIntakeRunCommand(id, "--dry-run");
    return strange.length === 0
        ? { learnt }
        : {
              refused: errorDiagnostic(
                  "NO_SUCH_PLACE",
                  `${label} has nothing with the name ${strange.map((name) => `"${name}"`).join(", ")} now. See the names: ${look}`,
                  "scopes"
              ),
          };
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

    if (change.ai !== undefined && integration.reads?.ai == null) {
        const message = `${integration.label} has no work for a model.`;
        return failReply(verb, [errorDiagnostic("NO_READER", message, "ai")]);
    }

    const reader = change.ai?.reader ?? null;
    const unfit = reader === null ? null : ((await port.readers()?.problem(reader)) ?? null);

    if (unfit !== null) {
        return failReply(verb, [errorDiagnostic("READER_REFUSED", unfit, "ai")]);
    }

    const places = await placesOf(integration, Object.keys(change.scopes ?? {}), ctx.db);

    if ("refused" in places) {
        return failReply(verb, [places.refused]);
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

        changed.settings = integration.stamp(changed.settings, formatLocalDate(now));
        const wrong = integration.settingsProblem(changed.settings);

        if (wrong !== null) {
            return refuse("BAD_SETTINGS", wrong, "settings");
        }

        const actions = Object.keys(integration.actions);
        const strange = Object.keys(change.approvals ?? {}).filter((action) => !actions.includes(action));
        return strange.length === 0
            ? { changed }
            : refuse(
                  "NO_SUCH_ACTION",
                  `${integration.label} cannot send ${strange.join(", ")}. It can send: ${actions.join(", ") || "nothing"}.`,
                  "approvals"
              );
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

        if (!dryRun) {
            intakeStore(ctx.db).bind(id, Object.keys(outcome.changed.scopes), places.learnt);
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
    ask: { integration?: string; since?: string; force?: boolean; rest?: boolean },
    { ctx, dryRun, limitMs }: Ask & { limitMs?: number }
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
    const rest = ask.rest === true;
    const limit = limitMs ?? (rest ? REST_LIMIT_MS : RUN_LIMIT_MS);
    const signal = AbortSignal.timeout(limit);
    const began = performance.now();
    const startedBy = pageOf(ctx.actor);
    const reports: IntakeRunResult["reports"] = [];
    const left: string[] = [];

    // The one that waits the longest goes first, so what a full run leaves is the first of the next one.
    const lastRun = ({ id }: Integration) => store.peek(id).lastRun?.getTime() ?? 0;

    for (const integration of chosen.toSorted((a, b) => lastRun(a) - lastRun(b))) {
        if (performance.now() - began > limit / 2) {
            left.push(integration.label);
            continue;
        }

        const { config, problem } = configOf(read.file, integration.id);
        const writer: WorkContext = { ...ctx, actor: intakeActor(integration.id) };
        const readers = port.readers();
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
                judge: readers === null ? null : (asked) => readers.call({ ...asked, startedBy }),
                notes: async () => (await port.readers()?.notes()) ?? "",
                owner: randomUUID(),
                now: () => new Date(ctx.now?.() ?? Date.now()),
            },
            {
                since: ask.since ?? null,
                force: ask.force === true || ask.since !== undefined || rest,
                dryRun,
                signal,
                pages: rest ? REST_PAGES : PAGES,
                rest,
                limit: PAGE_SIZE,
            }
        );
        reports.push(reportOf(problem === null ? report : { ...report, outcome: "blocked", problem }));
    }

    if (!dryRun) {
        await runOutbox(outboxDeps(port, ctx));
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

function outboxDeps(port: IntegrationPort, ctx: WorkContext): OutboxDeps {
    const actions = new Map(port.table().map(({ id, actions }) => [id, actions]));
    return {
        db: ctx.db,
        action(integration, action) {
            const known = actions.get(integration);
            return known !== undefined && Object.hasOwn(known, action) ? known[action] : undefined;
        },
        // Read at each look, not once for the run: an intake pass takes long, and what the owner turned off meanwhile
        // sends nothing. A file that does not read reads as off, so the text waits.
        config(integration) {
            try {
                return configOf(port.document().read(), integration).config;
            } catch (error) {
                logger.warn({ error }, "work outbox: the integrations file does not read, so nothing is sent");
                return null;
            }
        },
        person: port.person(),
        now: () => new Date(ctx.now?.() ?? Date.now()),
        // One limit for each send: one slow page must not abort the sends after it.
        get signal() {
            return AbortSignal.timeout(SEND_LIMIT_MS);
        },
    };
}

/** Why it does not go out, and the command that changes it. */
function refusedOut({ refused, why }: Refused, id: string, label: string): Diagnostic {
    const words: Record<OutboxRefusal, [code: string, message: string]> = {
        "no-such-action": ["NO_SUCH_ACTION", `${label} takes no comment from here.`],
        "bad-payload": ["BAD_TEXT", `It cannot go out: ${why}`],
        off: ["INTEGRATION_OFF", `${label} is off: ${workIntegrationUseCommand(id, "--enabled true")}`],
        "action-off": [
            "ACTION_OFF",
            `Comments to ${label} are off: ${workIntegrationUseCommand(id, `--approvals '{"comment":"ask"}'`)}`,
        ],
        sandbox: ["SANDBOX", "A sandbox home sends nothing out."],
    };
    return errorDiagnostic(...words[refused]);
}

/** What a person or an agent does next, by the state of the text. */
function outNote({ state, place, note }: OutboxRow): Diagnostic {
    switch (state) {
        case "asked":
            return infoDiagnostic("ASKED", `A window asks the owner. It goes to ${place} after his yes, not before.`);
        case "sent":
            return infoDiagnostic("SENT", `It is on ${place}${note === null ? "" : `: ${note}`}`);
        case "declined":
            return warningDiagnostic(
                "DECLINED",
                "The owner said no. Do not send this text again unless he asks for it."
            );
        case "lapsed":
            return warningDiagnostic("LAPSED", `It was not sent: ${note}. The same command asks again.`);
        case "failed":
            return errorDiagnostic("NOT_SENT", `${place} did not take it: ${note}`);
        case "sending":
            return warningDiagnostic(
                "UNKNOWN",
                `Nobody knows whether it arrived${note === null ? "" : ` (${note})`}. Look at ${place}; it is never sent a second time by itself.`
            );
    }
}

/** A comment on the page that an item came from. The owner's own goes at once; an agent's waits for his yes. */
export async function replyOutside(
    { ref, text }: { ref: string; text: string },
    { ctx, dryRun }: Ask
): Promise<Reply<ReplyResult>> {
    const verb = "reply";
    const port = ctx.ports.integrations;

    if (port === undefined) {
        return missing(verb);
    }

    const item = sqlView(ctx.db).resolve(ref)?.item;

    if (item === undefined) {
        return failReply(verb, [errorDiagnostic("NOT_FOUND", `No item ${ref}.`, "ref")]);
    }

    const { origin } = item.fields;

    if (origin === undefined || origin.link === null) {
        const message = `${item.id} came from no outside page, so there is no place to send it to.`;
        return failReply(verb, [errorDiagnostic("NO_PAGE", message, "ref")]);
    }

    const read = readFile<ReplyResult>(verb, port);

    if ("refused" in read) {
        return read.refused;
    }

    const integration = origin.key.slice(0, origin.key.indexOf(":"));
    const deps = outboxDeps(port, ctx);
    const call: OutboxCall = {
        integration,
        action: COMMENT,
        payload: { page: origin.link, text },
        item: item.id,
        place: origin.place,
        byOwner: ctx.actor.kind === "owner",
    };
    const checked = checkOut(deps, call);

    if ("refused" in checked) {
        return failReply(verb, [refusedOut(checked, integration, origin.label)]);
    }

    if (dryRun) {
        return okReply(verb, { dryRun, text, place: origin.place, out: null }, { dryRun });
    }

    const answer = await sendOut(deps, call);

    if ("refused" in answer) {
        return failReply(verb, [refusedOut(answer, integration, origin.label)]);
    }

    const note = outNote(answer.row);
    return note.severity === "error"
        ? failReply(verb, [note])
        : okReply(verb, { dryRun, text, place: origin.place, out: answer.row }, { diagnostics: [note] });
}

export async function outbox({ ref }: { ref?: string }, { ctx }: Ask): Promise<Reply<OutboxResult>> {
    const item = ref === undefined ? undefined : sqlView(ctx.db).resolve(ref)?.item.id;

    if (ref !== undefined && item === undefined) {
        return failReply("outbox", [errorDiagnostic("NOT_FOUND", `No item ${ref}.`, "ref")]);
    }

    return okReply("outbox", { rows: outboxRows(ctx.db, { item }) });
}

/** Sends what the owner said yes to since the last run, and closes what he refused or left for a week. */
export async function outboxRun({ ctx, dryRun }: Ask): Promise<Reply<OutboxResult>> {
    const verb = "outboxRun";
    const port = ctx.ports.integrations;

    if (port === undefined) {
        return missing(verb);
    }

    const read = readFile<OutboxResult>(verb, port);

    if ("refused" in read) {
        return read.refused;
    }

    if (dryRun) {
        const rows = outboxRows(ctx.db, { state: "asked", limit: -1 });
        return okReply(verb, { rows }, { dryRun });
    }

    return okReply(verb, { rows: await runOutbox(outboxDeps(port, ctx)) });
}

const notWritten = (error: unknown) =>
    errorDiagnostic("DAEMON_CONFIG_FAILED", `The daemon config could not be written: ${errorMessage(error)}`);
