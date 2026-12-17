import { existsSync, readdirSync } from "node:fs";
import {
    localTime,
    openReader,
    openWriter,
    requestLogRootFor,
    resolveProfile,
    type WindowFlags,
    windowFromFlags,
    withRunLock,
} from "@app/bazar/commands/shared";
import { bazarStorage, configValueAt, loadBazarConfig, setBazarConfigValue } from "@app/bazar/lib/config/load";
import { readChanges, resolveWindow } from "@app/bazar/lib/engine/windows";
import { notifyCandidates, notifyHistory } from "@app/bazar/lib/notify/candidates";
import { candidateKeys, planNotifications } from "@app/bazar/lib/notify/plan";
import { renderNotification } from "@app/bazar/lib/notify/render";
import { createStepContext } from "@app/bazar/lib/pipeline/context";
import {
    createRequestRecorder,
    expiredRequestDays,
    pruneRequestLog,
    requestLogCutoff,
    requestLogRoot,
} from "@app/bazar/lib/pipeline/request-log";
import { runRead } from "@app/bazar/lib/pipeline/run-read";
import { SOURCES } from "@app/bazar/lib/sources/index";
import { bazarDbPath, type Sql } from "@app/bazar/lib/store/db";
import { unknownOutcomeNotifications } from "@app/bazar/lib/store/notifications";
import { applyPrune, listSnapshotFiles, planPrune } from "@app/bazar/lib/store/prune";
import { latestFinishedRun } from "@app/bazar/lib/store/runs";
import { createSourceStateStore, listSourceStates } from "@app/bazar/lib/store/source-state";
import { registerTask, unregisterTask } from "@app/daemon/lib/register";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import type { Command } from "commander";

const log = logger.child({ component: "bazar:admin" });
const CANARY_DEADLINE_MS = 60_000;
const DAEMON_TASK = "bazar:run";
const PREVIEW_DEFAULT_RUNS = 10;
const PREVIEW_EVENT_LIMIT = 5000;

/** Read-only: the request-log day folders and index rows a prune would remove, by the cutoff pruneRequestLog uses. */
function planRequestPrune(input: { root: string; sql: Sql; keepDays: number; now: Date }): {
    days: string[];
    rows: number;
} {
    const cutoff = requestLogCutoff({ now: input.now, keepDays: input.keepDays });
    const rows =
        input.sql.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM requests WHERE at < ?").get(cutoff)?.n ?? 0;
    const days = existsSync(input.root)
        ? expiredRequestDays({ days: readdirSync(input.root), now: input.now, keepDays: input.keepDays })
        : [];
    return { days: days.sort(), rows };
}

export function registerAdminCommands(program: Command): void {
    program
        .command("prune")
        .description(
            "Writer: delete old run snapshots (all kept for keepAllDays, then one per day until keepDailyDays)"
        )
        .option("--dry-run", "print the plan, delete nothing")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(async (opts: { dryRun?: boolean; json?: boolean; db?: string }) => {
            const { snapshots, requestLog } = (await loadBazarConfig()).global;
            const prune = async () => {
                const db = opts.dryRun ? openReader(opts.db) : openWriter(opts.db);

                try {
                    const plan = planPrune({
                        files: listSnapshotFiles(db.raw),
                        now: new Date(),
                        keepAllDays: snapshots.keepAllDays,
                        keepDailyDays: snapshots.keepDailyDays,
                    });
                    const applied = opts.dryRun ? null : applyPrune(db.raw, plan);
                    // The request files of another database live beside it, so files and index rows go together.
                    const requestRoot = requestLogRootFor(opts.db);
                    const requestPlan = opts.dryRun
                        ? planRequestPrune({
                              root: requestRoot ?? requestLogRoot(),
                              sql: db.raw,
                              keepDays: requestLog.keepDays,
                              now: new Date(),
                          })
                        : null;
                    const requestDays = requestPlan
                        ? requestPlan.days.length
                        : pruneRequestLog({
                              root: requestRoot,
                              sql: db.raw,
                              keepDays: requestLog.keepDays,
                              now: new Date(),
                          });
                    return {
                        kept: plan.keep.length,
                        toRemove: plan.remove.length,
                        applied,
                        requestDays,
                        requestPlan,
                        dryRun: Boolean(opts.dryRun),
                    };
                } finally {
                    db.close();
                }
            };
            // A dry run writes nothing, not even the lock file and its folder on a fresh home.
            const result = opts.dryRun ? await prune() : await withRunLock(prune);

            if (opts.json) {
                out.result(result);
                return;
            }

            const verb = result.dryRun ? "would remove" : "removed";
            out.println(`Snapshots: ${result.kept} kept, ${result.toRemove} ${verb}.`);

            if (result.applied && result.applied.refused > 0) {
                out.log.warn(
                    `${result.applied.refused} snapshot path(s) outside the snapshot root were refused and kept.`
                );
            }

            if (result.applied && result.applied.failed > 0) {
                out.log.warn(
                    `${result.applied.failed} snapshot file(s) could not be deleted; a later prune retries them.`
                );
            }

            if (result.requestPlan) {
                const { days, rows } = result.requestPlan;
                out.println(
                    `Request log: ${days.length} day folder(s) older than the keep window would be removed${days.length > 0 ? ` (${days.join(", ")})` : ""}, and ${rows} index row(s).`
                );
            } else {
                out.println(`Request log: ${result.requestDays} day folder(s) older than the keep window removed.`);
            }
        });

    program
        .command("notify")
        .description("Reader: notification planning")
        .command("preview")
        .description("Which events of a window the rules would send, and why each other one was held back")
        .option("--profile [id]", "profile")
        .option("--cursor <name>", "window: after a cursor")
        .option("--runs <n>", "window: the newest N runs (default 10)")
        .option("--since <when>", "window: since a duration or time")
        .option("--since-run <id>", "window: after a run id")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(async (opts: WindowFlags & { profile?: string | boolean; json?: boolean; db?: string }) => {
            const ctx = await resolveProfile({ given: opts.profile, subcommand: ["notify", "preview"] });
            const now = new Date();
            const spec = windowFromFlags(opts, { mode: "runs", n: PREVIEW_DEFAULT_RUNS }, now);

            if (!ctx || !spec) {
                return;
            }

            const db = openReader(opts.db);

            try {
                const window = resolveWindow(db.raw, spec);
                const changes = readChanges(db.raw, { window, profile: ctx.id, limit: PREVIEW_EVENT_LIMIT });
                const events = changes.events;
                const labels = Object.fromEntries(Object.values(SOURCES).map((s) => [s.id, s.label]));
                const candidates = notifyCandidates(db.raw, { profile: ctx.id, events, sourceLabels: labels });
                const { rules, throttle } = ctx.profileConfig.notify;
                const history = notifyHistory(db.raw, {
                    profile: ctx.id,
                    now,
                    keys: candidateKeys({ profile: ctx.id, events: candidates, rules }),
                    recentMinutes: throttle.perListingCooldownMinutes,
                });
                const plan = planNotifications({
                    profile: ctx.id,
                    events: candidates,
                    rules,
                    throttle,
                    sentToday: history.sentToday,
                    history: history.history,
                    now,
                });

                if (opts.json) {
                    out.result({ ...plan, eventsCapped: changes.hasMore });
                    return;
                }

                if (changes.hasMore) {
                    out.log.warn(
                        `The window holds more than ${PREVIEW_EVENT_LIMIT} events; only the oldest ${PREVIEW_EVENT_LIMIT} were planned. Narrow it with --runs, --since or --since-run.`
                    );
                }

                const rows = [
                    ...plan.send.map((item) => ({ label: "send", item })),
                    ...plan.digest.map((item) => ({ label: "digest", item })),
                ];

                for (const { label, item } of rows) {
                    const text = renderNotification(item);
                    out.println(
                        `${label.padEnd(6)} ${item.ruleId.padEnd(12)} ${escapeTerminalControls(text.title)}: ${escapeTerminalControls(text.message)}`
                    );
                }

                const reasons = new Map<string, number>();

                for (const held of plan.held) {
                    reasons.set(held.reason, (reasons.get(held.reason) ?? 0) + 1);
                }

                out.println(
                    `${plan.send.length} to send, ${plan.digest.length} in a digest; held: ${[...reasons].map(([r, n]) => `${r} ${n}`).join(", ") || "none"}`
                );
            } finally {
                db.close();
            }
        });

    program
        .command("doctor")
        .description(
            "Reader: config, database, cooldowns, unknown-outcome notifications; --live sends one canary read per source"
        )
        .option("--live", "one head read per enabled source; writes nothing, refuses during a cooldown")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(async (opts: { live?: boolean; json?: boolean; db?: string }) => {
            const config = await loadBazarConfig();
            const path = opts.db ?? bazarDbPath();
            const db = openReader(opts.db);
            const problems: string[] = [];

            try {
                const runs = db.raw
                    .query<{ n: number; unfinished: number }, []>(
                        "SELECT COUNT(*) AS n, SUM(finished_at IS NULL) AS unfinished FROM runs"
                    )
                    .get();
                const last = latestFinishedRun(db.raw);
                const cooldowns = listSourceStates(db.raw).filter(
                    (s) => s.cooldown_until && Date.parse(s.cooldown_until) > Date.now()
                );
                const unknown = unknownOutcomeNotifications(db.raw);
                const live: Array<{ source: string; status: string; rows: number; error: string | null }> = [];

                if (unknown.length > 0) {
                    problems.push(
                        `${unknown.length} notifications were reserved or retried and never recorded (crash during dispatch); they are not resent`
                    );
                }

                if (!existsSync(path)) {
                    problems.push(`bazar.db does not exist yet: run ${toolCommand("bazar run")}`);
                }

                if (opts.live) {
                    for (const source of Object.values(SOURCES)) {
                        const sourceConfig = config.sources[source.id];

                        if (sourceConfig && !sourceConfig.enabled) {
                            continue;
                        }

                        if (cooldowns.some((c) => c.source === source.id)) {
                            live.push({ source: source.id, status: "refused_cooldown", rows: 0, error: null });
                            continue;
                        }

                        const query = Object.values(config.profiles).flatMap((p) => p.queries[source.id] ?? [])[0];

                        if (query === undefined) {
                            live.push({ source: source.id, status: "no_query", rows: 0, error: null });
                            continue;
                        }

                        const ctx = createStepContext({
                            source: source.id,
                            pacing: { ...source.defaults.pacing, ...sourceConfig?.pacing },
                            store: createSourceStateStore(db.raw, { readonly: true }),
                            signal: AbortSignal.timeout(CANARY_DEADLINE_MS),
                            // A diagnostic writes no archive file and no index row: the request goes to the day log only.
                            recorder: createRequestRecorder({ sql: null, enabled: false }),
                            timeoutMs: config.global.http.timeoutMs,
                        });

                        try {
                            const read = await runRead(
                                {
                                    source,
                                    query,
                                    options: sourceConfig?.options ?? source.defaults.options,
                                    route: sourceConfig?.route ?? source.defaultRoute,
                                    depth: "head",
                                },
                                ctx
                            );
                            live.push({
                                source: source.id,
                                status: read.status,
                                rows: read.listings.length,
                                error: "error" in read ? read.error : null,
                            });

                            if (read.status !== "ok") {
                                problems.push(`${source.id} canary read: ${read.status}`);
                            }
                        } catch (err) {
                            log.warn({ err, source: source.id }, "canary read threw");
                            live.push({
                                source: source.id,
                                status: "failed",
                                rows: 0,
                                error: err instanceof Error ? err.message : String(err),
                            });
                            problems.push(`${source.id} canary read threw`);
                        } finally {
                            await ctx.close();
                        }
                    }
                }

                const report = {
                    ok: problems.length === 0,
                    configPath: bazarStorage().getConfigPath(),
                    dbPath: path,
                    runs: runs?.n ?? 0,
                    unfinishedRuns: runs?.unfinished ?? 0,
                    lastFinishedRun: last ? { id: last.id, finishedAt: last.finished_at } : null,
                    cooldowns: cooldowns.map((c) => ({ source: c.source, until: c.cooldown_until })),
                    unknownOutcomeNotifications: unknown.map((n) => ({
                        id: n.id,
                        dedupeKey: n.dedupe_key,
                        reservedAt: n.reserved_at,
                    })),
                    live,
                    problems,
                };

                if (opts.json) {
                    out.result(report);
                } else {
                    out.println(`config  ${report.configPath}`);
                    out.println(`db      ${report.dbPath} (${report.runs} runs, ${report.unfinishedRuns} unfinished)`);
                    out.println(
                        `last    ${last ? `run ${last.id} at ${localTime(last.finished_at)}` : "no finished run"}`
                    );

                    for (const c of report.cooldowns) {
                        out.println(`cooldown ${c.source} until ${localTime(c.until)}`);
                    }

                    for (const l of live) {
                        out.println(`live    ${l.source}: ${l.status}, ${l.rows} rows${l.error ? `, ${l.error}` : ""}`);
                    }

                    for (const problem of problems) {
                        out.println(`problem ${problem}`);
                    }
                }

                if (problems.length > 0) {
                    process.exitCode = 1;
                }
            } finally {
                db.close();
            }
        });

    const config = program.command("config").description("Config at ~/.genesis-tools/bazar/config.json");

    config
        .command("get [key]")
        .description("Print the migrated config, or one dotted key (profiles.ps5.notify.throttle)")
        .action(async (key: string | undefined) => {
            const current = await loadBazarConfig();
            out.result(key ? (configValueAt(current, key) ?? null) : current);
        });

    config
        .command("set <key> <value>")
        .description("Set one dotted key; the value is read as JSON when it parses, else as a string")
        .action(async (key: string, value: string) => {
            let parsed: unknown = value;

            try {
                parsed = SafeJSON.parse(value, { strict: true });
            } catch (err) {
                log.debug({ err, key }, "config value is not JSON; stored as a string");
            }

            await setBazarConfigValue({ key, value: parsed });
            out.println(`${key} = ${SafeJSON.stringify(parsed, { strict: true })}`);
        });

    config
        .command("path")
        .description("Print the config file path")
        .action(() => {
            out.println(bazarStorage().getConfigPath());
        });

    const daemon = program.command("daemon").description(`The scheduled run (${toolCommand("daemon")})`);

    daemon
        .command("install")
        .description(`Register ${DAEMON_TASK}: ${toolCommand("bazar run --trigger scheduled")} every 15 minutes`)
        .option("--overwrite", "replace an existing registration")
        .action(async (opts: { overwrite?: boolean }) => {
            const created = await registerTask({
                name: DAEMON_TASK,
                command: toolCommand("bazar run --trigger scheduled"),
                every: "every 15 minutes",
                retries: 0,
                notify: "failure",
                description: "Read the bazar sources, record changes, notify",
                overwrite: opts.overwrite,
            });
            out.println(created ? `registered ${DAEMON_TASK}` : `${DAEMON_TASK} already registered (use --overwrite)`);
        });

    daemon
        .command("uninstall")
        .description(`Remove ${DAEMON_TASK}`)
        .action(async () => {
            const removed = await unregisterTask(DAEMON_TASK);
            out.println(removed ? `unregistered ${DAEMON_TASK}` : `${DAEMON_TASK} was not registered`);
        });
}
