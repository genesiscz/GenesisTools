import { writeFileSync } from "node:fs";
// lint-rules-ignore: the session to-do items are read from the question tool's decision log until P9's switch
import { decisionFiles } from "@app/question/lib/decisions/paths";
// lint-rules-ignore: the session to-do items are read from the question tool's decision log until P9's switch
import { kindOf, readDecisions } from "@app/question/lib/decisions/store";
import { toCliCommands } from "@genesiscz/utils/api-descriptor/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import type { FormatFlags } from "@genesiscz/utils/output/formats";
import { defineFormatter, emit, type Formatter } from "@genesiscz/utils/output/formatter";
import { errorDiagnostic, failReply, okReply, type Reply } from "@genesiscz/utils/output/reply";
import * as p from "@genesiscz/utils/prompts/p";
import { WORK_CLI_POSITIONAL, type WorkMethodName, workApi, workMethods } from "@genesiscz/utils/work/api";
import { actorLabel } from "@genesiscz/utils/work/changes";
import { callOptionsOf } from "@genesiscz/utils/work/door";
import { workFormatters } from "@genesiscz/utils/work/formatters";
import { type MirrorReport, mirrorSessionTodos } from "@genesiscz/utils/work/legacy/session-todos";
import { ingestLegacyHandoff } from "@genesiscz/utils/work/legacy/shadow";
import type { CloseCheck } from "@genesiscz/utils/work/model/item";
import { type ShowResult, showItem } from "@genesiscz/utils/work/read";
import { setWorkConfigValue, workConfigPath } from "@genesiscz/utils/work/rules/load";
import { machineSettingPath, machineSettingValue, setMachineSetting } from "@genesiscz/utils/work/rules/machine";
import { openWorkDb, withWorkDb } from "@genesiscz/utils/work/store/db";
import type { Command } from "commander";
import { openLegacySource } from "../adapters/legacy-source";
import { callWorkDoor, movedStore, refusedRoute, routeHere } from "../doors";
import { checkWork, type DoctorReport } from "../lib/doctor";
import { batchHelp } from "./batch-help";
import { cliDoorFor } from "./emit";
import { registerStoreCommand } from "./store";

const FORMAT_OPTIONS = [
    { flags: "--json", description: "print the reply object as JSON" },
    { flags: "--json-compact", description: "the data as columns and positional rows" },
    { flags: "--toon", description: "the data as TOON" },
    { flags: "--md", description: "the data as markdown" },
    { flags: "--format <format>", description: "text|md|json|json-compact|toon" },
];

const WRITE_OPTIONS = [
    {
        flags: "--request-id <id>",
        description: "a repeat with the same id returns the stored reply and writes nothing",
    },
    { flags: "--dry-run", description: "print the changes, write nothing" },
    {
        flags: "--owner-said <words>",
        description: "record the owner's words in the journal",
    },
    {
        flags: "--override <why>",
        description: "do a write that a role rule refuses; the journal keeps who did it and why",
    },
];

/** Every method command takes it: which store the call goes to. */
const STORE_OPTION = {
    flags: "--store <name>",
    description: "the store to call: local, or a joined one (default: the project's)",
};

const VIEW_OPTIONS: Partial<Record<WorkMethodName, { flags: string; description: string }[]>> = {
    context: [{ flags: "--explain", description: "print the evidence of each fact and the candidates that lost" }],
    config: [{ flags: "--explain", description: "print the value of each layer" }],
    watch: [{ flags: "--off", description: "stop watching (the method's on: false)" }],
    finish: [
        {
            flags: "--run-check",
            description:
                "run the item's stored close-check command first (a terminal only, after a yes); exit 0 adds it to the proof",
        },
    ],
};

function isMethod(name: string): name is WorkMethodName {
    return Object.hasOwn(workMethods, name);
}

function formatFlags(extra: Record<string, unknown>): FormatFlags {
    return {
        ...(typeof extra.format === "string" ? { format: extra.format } : {}),
        ...(extra.json === true ? { json: true } : {}),
        ...(extra.jsonCompact === true ? { jsonCompact: true } : {}),
        ...(extra.toon === true ? { toon: true } : {}),
        ...(extra.md === true ? { md: true } : {}),
    };
}

function emitAs<T>(reply: Reply<T>, formatter: Formatter<T>, flags: FormatFlags, store?: string): void {
    emit(reply, formatter, flags, cliDoorFor(store));
}

/** Runs one method of `workApi` for the CLI and prints its reply. */
export async function runMethod(
    method: string,
    params: Record<string, unknown>,
    extra: Record<string, unknown>
): Promise<void> {
    if (!isMethod(method)) {
        return;
    }

    if (method === "uiSet" && typeof params.value === "string") {
        // The CLI gives the value as text; JSON is read as JSON, anything else stays a string.
        try {
            params.value = SafeJSON.parse(params.value, { strict: true });
        } catch {
            // A plain word is a string value.
        }
    }

    if (method === "weekAccept" && params.items !== undefined) {
        // The command builder reads JSON already; only text that it could not read is still a string.
        try {
            const items =
                typeof params.items === "string" ? SafeJSON.parse(params.items, { strict: true }) : params.items;
            params.items = Array.isArray(items) ? items : [items];
        } catch (error) {
            const message = `items is not JSON: ${String(error)}`;
            emitAs(
                failReply("weekAccept", [errorDiagnostic("BAD_JSON", message, "items")]),
                workFormatters().weekAccept,
                formatFlags(extra)
            );
            return;
        }
    }

    if (method === "watch" && extra.off === true) {
        params.on = false;
    }

    if (method === "configSet") {
        for (const key of ["notify", "restore"] as const) {
            const raw = params[key];

            if (typeof raw !== "string" && !(Array.isArray(raw) && raw.every((value) => typeof value === "string"))) {
                continue;
            }

            try {
                // The generic CLI supports flat values; this method's two structured inputs are JSON.
                params[key] = SafeJSON.parse(typeof raw === "string" ? raw : raw.join(","), { strict: true });
            } catch (error) {
                emitAs(
                    failReply("configSet", [errorDiagnostic("BAD_JSON", `${key} is not JSON: ${String(error)}`, key)]),
                    workFormatters().configSet,
                    formatFlags(extra)
                );
                return;
            }
        }
    }

    const store = typeof extra.store === "string" ? extra.store : undefined;

    if (method === "finish") {
        const project = typeof params.project === "string" ? params.project : undefined;
        const ask = { ...(store !== undefined ? { store } : {}), ...(project !== undefined ? { project } : {}) };
        const route = routeHere(ask);
        // Refused before the proof prompt: a store joined during that wait must not receive the finish.
        if (route.kind === "broken") {
            emitAs(refusedRoute("finish", store, route), workFormatters().finish, formatFlags(extra), store);
            return;
        }

        const remote = route.kind === "server";
        const prepared = await prepareFinish(params, extra.runCheck === true, cliFinishIo({ remote }));

        if ("refused" in prepared) {
            emitAs(prepared.refused, workFormatters().finish, formatFlags(extra), store);
            return;
        }

        // The check and the typed proof took time.
        const moved = movedStore("finish", route, ask);

        if (moved !== undefined) {
            emitAs(moved, workFormatters().finish, formatFlags(extra), store);
            return;
        }

        Object.assign(params, prepared.params);
    }

    const reply = await callWorkDoor(method, params, {
        ...callOptionsOf(extra),
        ...(store !== undefined ? { store } : {}),
        quiet: false,
    });
    const formatters = workFormatters({
        ...(typeof params.section === "string" ? { section: params.section } : {}),
        ...(extra.explain === true ? { explain: true } : {}),
    });
    // The formatter of this method; the door returns its reply as unknown, so the door widens the formatter.
    const formatter = formatters[method] as Formatter<unknown>;
    emitAs(reply, formatter, formatFlags(extra), store);
}

const fileFormatter = defineFormatter<{ file: string }>({ text: (d) => [`wrote ${d.file}`] });

/** What `finish --run-check` may do where it runs (spec 2026-12-09, P5 decision 3). */
export type CloseCheckRun = "run" | "needs-tty" | "no-command";

export function closeCheckRunPolicy(input: {
    stdinTTY: boolean;
    stdoutTTY: boolean;
    hasCommand: boolean;
}): CloseCheckRun {
    if (!input.hasCommand) {
        return "no-command";
    }

    return input.stdinTTY && input.stdoutTTY ? "run" : "needs-tty";
}

/** An item's close check and the change that set it, which the CLI shows before it runs the command. */
export interface CloseCheckFacts {
    check: CloseCheck;
    setBy: string | null;
    setTs: string | null;
}

function setsCloseCheck(payload: unknown): boolean {
    if (typeof payload !== "object" || payload === null) {
        return false;
    }

    const patch = "set" in payload && typeof payload.set === "object" && payload.set !== null ? payload.set : payload;
    const fields = "fields" in patch ? patch.fields : undefined;
    return typeof fields === "object" && fields !== null && "closeCheck" in fields;
}

export function closeCheckFacts(shown: ShowResult | null): CloseCheckFacts | null {
    const check = shown?.item.fields.closeCheck;

    if (shown === null || check === undefined) {
        return null;
    }

    const setter = shown.log.findLast((change) => setsCloseCheck(change.payload));
    return { check, setBy: setter !== undefined ? actorLabel(setter.actor) : null, setTs: setter?.ts ?? null };
}

/** What the CLI part of finish reads and asks; the tests pass a fake. */
export interface FinishIo {
    stdinTTY: boolean;
    stdoutTTY: boolean;
    cwd: string;
    closeCheckOf(ref: string): CloseCheckFacts | null;
    say(line: string): void;
    confirm(question: string): Promise<boolean>;
    /** The proof line typed at the prompt; null when the prompt was cancelled. */
    askProof(): Promise<string | null>;
    /** The command's exit code; null when a signal or the timeout ended it. */
    runShell(command: string, cwd: string): Promise<number | null>;
}

const CLOSE_CHECK_TIMEOUT_MS = 10 * 60_000;

function closeCheckLines(ref: string, facts: CloseCheckFacts): string[] {
    const setBy =
        facts.setBy !== null
            ? [
                  `  set by ${facts.setBy}${facts.setTs !== null ? ` at ${formatLocalDateTimeStamp(facts.setTs, { seconds: false })}` : ""}`,
              ]
            : [];
    return [
        `How to verify ${ref} can be closed: ${facts.check.text}`,
        ...(facts.check.command !== undefined ? [`  $ ${facts.check.command}`] : []),
        ...setBy,
    ];
}

function finishRefused(code: string, message: string, data?: Record<string, unknown>): { refused: Reply<never> } {
    return {
        refused: failReply("finish", [{ ...errorDiagnostic(code, message), ...(data !== undefined ? { data } : {}) }]),
    };
}

/**
 * The CLI's own part of finish (spec 2026-12-09, P5): the proof prompt on a terminal, and `--run-check`, which runs
 * the stored close-check command only on a terminal and only after a yes. It writes nothing; the finish call after it
 * does. A stored command never runs from MCP, the web door, the Swift client or the daemon: none of them has this.
 */
export async function prepareFinish(
    params: Record<string, unknown>,
    runCheck: boolean,
    io: FinishIo
): Promise<{ params: Record<string, unknown> } | { refused: Reply<never> }> {
    const ref = typeof params.ref === "string" ? params.ref : "";
    const given = typeof params.proof === "string" && params.proof.trim().length > 0 ? params.proof.trim() : undefined;
    const facts = io.closeCheckOf(ref);
    const terminal = io.stdinTTY && io.stdoutTTY;

    if (!runCheck) {
        if (given !== undefined || !terminal) {
            return { params };
        }

        for (const line of facts !== null ? closeCheckLines(ref, facts) : []) {
            io.say(line);
        }

        const typed = (await io.askProof())?.trim();
        return { params: typed !== undefined && typed.length > 0 ? { ...params, proof: typed } : params };
    }

    const command = facts?.check.command;
    const policy = closeCheckRunPolicy({
        stdinTTY: io.stdinTTY,
        stdoutTTY: io.stdoutTTY,
        hasCommand: command !== undefined,
    });

    if (policy === "no-command" || facts === null || command === undefined) {
        return finishRefused(
            "NO_CLOSE_CHECK_COMMAND",
            `${ref} has no close-check command to run; nothing was finished.`
        );
    }

    if (policy === "needs-tty") {
        return finishRefused(
            "CLOSE_CHECK_NEEDS_TTY",
            `--run-check runs a stored command only on a terminal, after a yes. Run it in your own shell, then finish with its proof; nothing was finished:\n  $ ${command}`,
            { command }
        );
    }

    for (const line of closeCheckLines(ref, facts)) {
        io.say(line);
    }

    if (!(await io.confirm(`Run this command in ${io.cwd}?`))) {
        return finishRefused("CLOSE_CHECK_DECLINED", "The close check did not run; nothing was finished.");
    }

    const proof = given ?? (await io.askProof())?.trim();
    const exit = await io.runShell(command, io.cwd);

    if (exit !== 0) {
        return finishRefused(
            "CLOSE_CHECK_FAILED",
            `The close check \`${command}\` ${exit === null ? "was stopped (a signal or the 10 minute limit)" : `exited ${exit}`}; nothing was finished.`,
            { command, exit }
        );
    }

    const ran = `Close check \`${command}\` exited 0 in ${io.cwd}`;
    return { params: { ...params, proof: proof !== undefined && proof.length > 0 ? `${proof}. ${ran}` : ran } };
}

/** `remote`: the item lives on a server, so no close check of this machine's store speaks for it, and none runs. */
function cliFinishIo({ remote }: { remote: boolean }): FinishIo {
    return {
        stdinTTY: process.stdin.isTTY === true,
        stdoutTTY: process.stdout.isTTY === true,
        cwd: process.cwd(),
        closeCheckOf: (ref) => (remote ? null : withWorkDb(undefined, (db) => closeCheckFacts(showItem(db, ref)))),
        say: (line) => out.printlnErr(line),
        confirm: async (message) => (await p.confirm({ message, initialValue: false, cancel: "back" })) === true,
        askProof: async () => {
            const typed = await p.text({ message: "Proof: the command, where it ran, the commit", cancel: "back" });
            return typeof typed === "string" ? typed : null;
        },
        runShell: async (command, cwd) => {
            const child = Bun.spawn([env.paths.getShell(), "-c", command], {
                cwd,
                stdin: "inherit",
                stdout: "inherit",
                stderr: "inherit",
                timeout: CLOSE_CHECK_TIMEOUT_MS,
            });
            const code = await child.exited;
            return child.signalCode !== null ? null : code;
        },
    };
}

const configSetFormatter = defineFormatter<{ path: string; file: string }>({
    text: (d) => [`set ${d.path} in ${d.file}`],
});

/**
 * `tools work config set <path> <json>`. A machine setting (machine.triggers.*, machine.reminders.*) goes through
 * setMachineSetting, the writer of the machineSet method, so the CLI and every door share one writer and one set of
 * bounds; any other path goes through setWorkConfigValue as before. The reply is the same either way.
 */
export async function configSetReply(
    path: string,
    raw: string,
    configPath = workConfigPath()
): Promise<Reply<{ path: string; file: string }>> {
    let value: unknown;

    try {
        value = SafeJSON.parse(raw, { strict: true });
    } catch (error) {
        return failReply("config set", [errorDiagnostic("BAD_JSON", `The value is not JSON: ${String(error)}`)]);
    }

    const machine = machineSettingPath(path);
    const result =
        machine !== undefined && (value === null || machineSettingValue(value) !== null)
            ? await setMachineSetting({ path: machine, value: machineSettingValue(value), configPath })
            : await setWorkConfigValue({ path, value: value === null ? undefined : value, configPath });

    return result.ok
        ? okReply("config set", { path, file: configPath })
        : failReply("config set", [errorDiagnostic("CONFIG_REFUSED", result.problem)]);
}

function registerConfigSet(config: Command | undefined): void {
    config
        ?.command("set")
        .description(
            "Set one value of the machine file by a dotted path, e.g. projects.App.rules.types.bug.fields.where"
        )
        .argument("<path>", "a dotted path into ~/.genesis-tools/work/config.json")
        .argument("<json>", 'the value as JSON, e.g. \'{"level":"required"}\'; null removes the key')
        .option("--json", "print the reply object as JSON")
        .action(async (path: string, raw: string, opts: { json?: boolean }) => {
            emitAs(await configSetReply(path, raw), configSetFormatter, opts);
        });
}

export function registerWorkCommands(program: Command): void {
    const commands = toCliCommands(workApi, program, {
        positional: WORK_CLI_POSITIONAL,
        extra: (method) => [
            ...FORMAT_OPTIONS,
            STORE_OPTION,
            ...(method.effect === "read" ? [] : WRITE_OPTIONS),
            ...(isMethod(method.name) ? (VIEW_OPTIONS[method.name] ?? []) : []),
        ],
        run: runMethod,
    });
    registerConfigSet(commands.get("config"));
    registerStoreCommand(program);
    commands.get("batch")?.addHelpText("after", batchHelp());
    // The spec's spelling (P5 decision 5); the method keeps the camel-case name every other door uses.
    commands.get("addMember")?.alias("add-member");
    commands.get("tagSet")?.alias("tag-set");
    commands.get("tagRename")?.alias("tag-rename");
    commands.get("tagDelete")?.alias("tag-delete");
    commands.get("uiGet")?.alias("ui-get");
    commands.get("uiSet")?.alias("ui-set");
    commands.get("commentEdit")?.alias("comment-edit");
    commands.get("machineSet")?.alias("machine-set");
    commands.get("commentDelete")?.alias("comment-delete");
    commands.get("proofEdit")?.alias("proof-edit");
    commands.get("triggersRun")?.alias("triggers-run");
    // Explicit, as `tools hub notify install`: a store write never changes launchd (spec 2026-12-09, P4 decision 6). Both are
    // methods, so the Work screen's Install and Uninstall buttons and every door share one writer each.
    commands.get("triggersInstall")?.alias("triggers-install");
    commands.get("triggersUninstall")?.alias("triggers-uninstall");
    commands.get("integrationUse")?.alias("integration-use");
    commands.get("outboxRun")?.alias("outbox-run");
    commands.get("startAgent")?.alias("start-agent");
    commands.get("aiUsage")?.alias("ai-usage");
    commands.get("reminderDraft")?.alias("reminder-draft");
    commands.get("reminderWrite")?.alias("reminder-write");
    commands.get("weekAccept")?.alias("week-accept");
    commands.get("intakeRun")?.alias("intake-run");
    commands.get("intakeInstall")?.alias("intake-install");
    commands.get("intakeUninstall")?.alias("intake-uninstall");
    commands.get("routineSet")?.alias("routine-set");
    commands.get("routinesRun")?.alias("routines-run");
    commands.get("routinesInstall")?.alias("routines-install");
    commands.get("routinesUninstall")?.alias("routines-uninstall");
    // Sprints (w_jdvvcrif).
    commands.get("sprintSet")?.alias("sprint-set");
    commands.get("sprintDelete")?.alias("sprint-delete");
    commands
        .get("configSet")
        ?.alias("config-set")
        .addHelpText(
            "after",
            `\nSupply exactly one of --notify or --restore as quoted JSON. Project scope requires a current project or --project.
Set level to null to inherit the next applicable rule.
  ${toolCommand("work", "config-set")} --scope project --project Orchard --notify '{"type":"bug","action":"spotted","level":null}'
  ${toolCommand("work", "config-set")} --scope global --restore '[{"type":"bug","action":"spotted","from":null,"to":"inbox"}]'`
        );

    program
        .command("dump")
        .description("Write one item with everything it holds to a JSON file")
        .argument("<ref>")
        .requiredOption("--out <file>")
        .action((ref: string, opts: { out: string }) => {
            const db = openWorkDb();

            try {
                const shown = showItem(db, ref);

                if (shown === null) {
                    emitAs(failReply("dump", [errorDiagnostic("NOT_FOUND", `No item ${ref}.`)]), fileFormatter, {});
                    return;
                }

                writeFileSync(opts.out, `${SafeJSON.stringify(shown, null, 2)}\n`);
                emitAs(okReply("dump", { file: opts.out }), fileFormatter, {});
            } finally {
                db.close();
            }
        });

    const migrate = program.command("migrate").description("Bring the old stores into the work store");
    migrate
        .command("backfill")
        .description("Ingest every handoff of the old store (safe to repeat)")
        .option("--json", "print the reply object as JSON")
        .action((opts: { json?: boolean }) => {
            const db = openWorkDb();
            const source = openLegacySource({ catchUp: true });
            const formatter = defineFormatter<{ handoffs: number; failed: number; items: number }>({
                text: (d) => [`ingested ${d.handoffs} handoffs; the store holds ${d.items} items`],
            });

            try {
                let handoffs = 0;
                let failed = 0;

                for (const handoff of source.handoffs()) {
                    try {
                        ingestLegacyHandoff(db, handoff, source.events(handoff.id));
                        handoffs++;
                    } catch (error) {
                        failed++;
                        out.printlnErr(`${handoff.id}: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }

                const items = (db.query("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n;
                emitAs(
                    failed > 0
                        ? failReply("migrate backfill", [
                              errorDiagnostic("BACKFILL_FAILED", `${failed} handoffs failed; see the lines above.`),
                          ])
                        : okReply("migrate backfill", { handoffs, failed, items }),
                    formatter,
                    opts
                );
            } finally {
                source.close();
                db.close();
            }
        });

    migrate
        .command("session-todos")
        .description("Mirror the numbered to-do items of the decision log into the work store (safe to repeat)")
        .option("--json", "print the reply object as JSON")
        .action((opts: { json?: boolean }) => {
            const rows = readDecisions(decisionFiles().file).filter((row) => kindOf(row) === "todo");
            const formatter = defineFormatter<MirrorReport>({
                text: (d) => [`session to-do items: ${d.created} new, ${d.changed} changed, ${d.unchanged} unchanged`],
            });
            const report = withWorkDb(undefined, (db) => mirrorSessionTodos(db, rows));
            emitAs(okReply("migrate session-todos", report), formatter, opts);
        });

    program
        .command("doctor")
        .description("Check the work store; --parity compares it with the old handoff read model (a pure read)")
        .option("--parity", "compare every handoff with the old read model")
        .option("--json", "print the reply object as JSON")
        .action((opts: { parity?: boolean; json?: boolean }) => {
            const formatter = defineFormatter<DoctorReport>({ text: (d) => [d.message] });
            emitAs(
                checkWork(opts.parity === true ? () => openLegacySource({ catchUp: false }) : undefined),
                formatter,
                opts
            );
        });
}
