import { resolveKinds } from "@app/macos/commands/clones/kinds";
import { applyLogLevel } from "@app/macos/commands/clones/log-level";
import { addMinRealOptions } from "@app/macos/commands/clones/min-real-flags";
import {
    closestProcessIds,
    IntegrityError,
    listProcesses,
    RollbackSpaceError,
    readProcess,
    rollbackProcess,
    runOptimize,
} from "@app/macos/lib/clones/audit";
import {
    cachePlan,
    getCachedPlan,
    membersMatch,
    planCacheParams,
    stampRoots,
    stampsMatch,
} from "@app/macos/lib/clones/cache";
import { collapseDuplicates } from "@app/macos/lib/clones/collapse";
import { discoverRoots, RepoNotFoundError } from "@app/macos/lib/clones/discover";
import { FileMetaCache } from "@app/macos/lib/clones/file-meta-cache";
import { type MinRealFlags, parseCount, resolveMinReal } from "@app/macos/lib/clones/min-real";
import { expandNodeModules, resolveRoots } from "@app/macos/lib/clones/orchestrator";
import { DEFAULT_MIN_REAL } from "@app/macos/lib/clones/reclaim";
import { emitClonesError } from "@app/macos/lib/clones/render/envelope";
import { JsonRenderer, resolveFormat, resolveRenderer } from "@app/macos/lib/clones/render/index";
import type { DuplicateSet, ProcessReport } from "@app/macos/lib/clones/render/types";
import { loadClonesConfig } from "@app/macos/lib/clones/store";
import { TARGET_KIND_VALUES } from "@app/macos/lib/clones/targets";
import { isInteractive, parseVariadic, suggestCommand } from "@genesiscz/utils/cli";
import { printLn } from "@genesiscz/utils/cli/stdout";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatBytes } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { CloneUnsupportedError } from "@genesiscz/utils/macos/apfs";
import * as p from "@genesiscz/utils/prompts/p";
import { Command, Option } from "commander";
import pc from "picocolors";

const log = logger.child({ component: "clones:optimize-cmd" });

function collect(value: string, previous: string[]): string[] {
    return [...previous, value];
}

export interface OptimizeOpts extends MinRealFlags {
    limit?: string;
    format?: string;
    apply?: boolean;
    rollback?: boolean;
    list?: boolean;
    log?: boolean;
    process?: string;
    cache: boolean;
    yes?: boolean;
    nodeModules?: boolean;
    dir: string[];
    worktreesOf?: string;
    targets?: string | boolean;
    include: string[];
    exclude: string[];
    verbose?: boolean;
    silent?: boolean;
}

export function dryRunReport(roots: string[], sets: DuplicateSet[]): ProcessReport {
    const now = new Date().toISOString();
    const projected = sets.reduce((s, x) => s + x.reclaimable, 0);
    return {
        id: `${now.replace(/[:.]/g, "-")}.${process.pid}`,
        state: "dry-run",
        roots,
        startedAt: now,
        endedAt: now,
        planCache: { hit: false },
        ops: [],
        totals: { cloned: 0, skipped: 0, errors: 0, bytesReclaimed: projected },
    };
}

function invalidArguments(opts: OptimizeOpts, message: string): Promise<void> {
    return emitClonesError({
        format: opts.format,
        kind: "invalid-arguments",
        message,
        command: opts.apply ? "optimize --apply" : "optimize",
    });
}

async function missingProcess(format: string | undefined, command: string): Promise<void> {
    const message = `${command} requires --process <id>.`;
    await emitClonesError({ format, kind: "missing-process", message, command });
    console.error(message);
}

async function unknownProcess(format: string | undefined, command: string, id: string): Promise<void> {
    const near = closestProcessIds(id);
    await emitClonesError({
        format,
        kind: "unknown-process",
        message: `Unknown process "${id}".`,
        command,
        extra: { processId: id, closest: near },
    });
    console.error(`Unknown process "${id}".`);
    if (near.length > 0) {
        console.error(`Closest: ${near.join(", ")}`);
    }
}

export function createOptimizeCommand(): Command {
    const cmd = addMinRealOptions(new Command("optimize"), "Minimum real size to consider", "10MB")
        .description(
            "Clone duplicate files of any kind under the roots you name (every file at or above --min-real); dry run by default, --apply acts (audited, reversible)"
        )
        .argument("[roots...]", "Roots to optimize (default: configured watchedDirs, else cwd)")
        .addOption(
            new Option("--format <format>", "Output format").choices(["auto", "table", "json", "jsonl"]).default("auto")
        )
        .option("--apply", "Actually convert duplicates into clones (requires confirm)", false)
        .option("--rollback", "Un-share a previous process's clones (requires --process)", false)
        .option("--list", "List recorded optimize runs, newest first", false)
        .option("--limit <n>", "With --list: only the newest N runs")
        .option("--log", "Replay a process's JSONL audit log (requires --process)", false)
        .option("--process <id>", "Target process id for --log / --rollback")
        .option("--no-cache", "Ignore the 60 s plan cache; force a fresh scan")
        .option("--yes", "Non-interactive confirm (required for --apply/--rollback in non-TTY)", false)
        .option("--node-modules", "Expand each root to its node_modules dirs", false)
        .option("--dir <path>", "Search this directory for install trees (repeatable)", collect, [])
        .option("--worktrees-of <repo>", "Resolve this repo's git worktrees, siblings included")
        .option(
            "--targets [kinds]",
            `What to scan under --dir: ${TARGET_KIND_VALUES.join(", ")} (every file under each dir)`
        )
        .option("--include <glob>", "Include glob (repeatable)", collect, [])
        .option("--exclude <glob>", "Exclude glob (repeatable, wins over --include)", collect, [])
        .option("-v, --verbose", "Verbose logging", false)
        .option("--silent", "Suppress non-essential output", false)
        .action(async (rootsArg: string[], opts: OptimizeOpts) => {
            applyLogLevel(opts);
            if (opts.list) {
                const limit = opts.limit === undefined ? undefined : parseCount(opts.limit);
                if (limit === null) {
                    const message = `--limit must be a whole number above 0, got "${opts.limit}".`;
                    await invalidArguments(opts, message);
                    console.error(message);
                    process.exitCode = 1;
                    return;
                }

                const report = listProcesses(limit === undefined ? {} : { limit });
                await printLn(resolveRenderer(resolveFormat(opts.format)).processList(report));
                process.exitCode = 0;
                return;
            }

            if (opts.log) {
                if (!opts.process) {
                    await missingProcess(opts.format, "optimize --log");
                    process.exit(1);
                }

                const rep = readProcess(opts.process);
                if (!rep) {
                    await unknownProcess(opts.format, "optimize --log", opts.process);
                    process.exit(1);
                }

                const fmt = resolveFormat(opts.format);
                if (fmt === "jsonl") {
                    await printLn(new JsonRenderer().processReportJsonl(rep));
                } else {
                    await printLn(resolveRenderer(fmt).processReport(rep));
                }

                process.exitCode = 0;
                return;
            }

            if (opts.rollback) {
                if (!opts.process) {
                    await missingProcess(opts.format, "optimize --rollback");
                    process.exit(1);
                }

                const existing = readProcess(opts.process);
                if (!existing) {
                    await unknownProcess(opts.format, "optimize --rollback", opts.process);
                    process.exit(1);
                }

                if (isInteractive()) {
                    p.intro(pc.bgCyan(pc.black(" clones optimize --rollback ")));
                    p.log.warn(
                        `Will re-allocate shared bytes for ${existing.totals.cloned} clone(s) in ${opts.process}.`
                    );
                    const token = await p.text({
                        message: 'Type "rollback" to proceed',
                        validate: (v) => (v === "rollback" ? undefined : 'Type exactly "rollback" or Ctrl-C'),
                        cancel: "back",
                    });

                    if (p.isCancel(token) || token !== "rollback") {
                        p.cancel("Aborted — nothing was changed.");
                        process.exit(0);
                    }
                } else if (!opts.yes) {
                    await emitClonesError({
                        format: opts.format,
                        kind: "confirm-required",
                        message: "optimize --rollback requires confirmation. In non-interactive mode pass --yes.",
                        command: "optimize --rollback",
                        extra: { processId: opts.process },
                    });
                    console.error("optimize --rollback requires confirmation. In non-interactive mode pass --yes.");
                    console.error(
                        suggestCommand(toolCommand("macos", "clones", "optimize"), {
                            add: ["--rollback", "--process", opts.process, "--yes"],
                            subcommand: ["clones", "optimize"],
                        })
                    );
                    process.exit(1);
                }

                try {
                    const rolled = rollbackProcess(opts.process);
                    await printLn(resolveRenderer(resolveFormat(opts.format)).processReport(rolled));
                    process.exitCode = rolled.totals.errors > 0 ? 1 : 0;
                } catch (err) {
                    if (err instanceof RollbackSpaceError) {
                        const message = `Cannot rollback: needs ~${err.required} bytes (×1.1), only ${err.available} available.`;
                        await emitClonesError({
                            format: opts.format,
                            kind: "rollback-space",
                            message,
                            command: "optimize --rollback",
                            extra: { processId: opts.process, required: err.required, available: err.available },
                        });
                        console.error(message);
                        process.exit(1);
                    }

                    throw err;
                }

                return;
            }

            const cfg = await loadClonesConfig();
            const include = parseVariadic(opts.include);
            let roots: string[];
            let targets: string[] = [];
            // Any selector flag turns on discovery, not just --dir: without
            // this, `--targets vendor` alone was silently ignored and the
            // narrowing flag widened the scan instead.
            const discovering = opts.dir.length > 0 || opts.targets !== undefined || opts.worktreesOf !== undefined;
            if (discovering) {
                // `--include node_modules` filters FILE relpaths inside a root
                // that IS node_modules, so it would drop nearly everything.
                const kindInInclude = include.find((g) => (TARGET_KIND_VALUES as readonly string[]).includes(g));
                if (kindInInclude !== undefined) {
                    const message = `--include ${kindInInclude} filters FILE paths; to pick which trees to scan under --dir use --targets.`;
                    await invalidArguments(opts, message);
                    console.error(message);
                    console.error(
                        suggestCommand(toolCommand("macos", "clones", "optimize"), {
                            remove: ["--include"],
                            add: ["--targets", kindInInclude],
                            subcommand: ["clones", "optimize"],
                        })
                    );
                    process.exit(1);
                }

                if (opts.nodeModules) {
                    // Discovery already returns install trees, so expanding
                    // them again finds nothing — yet `nodeModules: true` went
                    // into the cache key and made it lie about the scan.
                    const message = "--node-modules cannot be combined with --dir / --targets / --worktrees-of.";
                    await invalidArguments(opts, message);
                    console.error(message);
                    console.error(
                        suggestCommand(toolCommand("macos", "clones", "optimize"), {
                            remove: ["--node-modules"],
                            add: ["--targets", "node_modules"],
                            subcommand: ["clones", "optimize"],
                        })
                    );
                    process.exit(1);
                }

                // Same resolver as `reclaim`: a bare --targets prompts in a TTY
                // and prints the possible values otherwise, from both doors.
                const resolvedTargets = await resolveKinds({
                    raw: opts.targets,
                    fallback: ["gitignored"],
                    flag: "--targets",
                    values: TARGET_KIND_VALUES,
                    subcommand: ["clones", "optimize"],
                });
                if (resolvedTargets === null) {
                    await invalidArguments(opts, "Invalid --targets selection");
                    return;
                }

                targets = resolvedTargets;
                try {
                    // Positional roots are search dirs here too; dropping them
                    // whenever --dir was present silently narrowed the scan.
                    const discovered = await discoverRoots({
                        dirs: [...(rootsArg ?? []), ...opts.dir],
                        targets,
                        ...(opts.worktreesOf !== undefined ? { worktreesOf: opts.worktreesOf } : {}),
                    });
                    roots = discovered.roots;
                    for (const s of discovered.skipped) {
                        log.info({ path: s.path, reason: s.reason }, "root skipped");
                    }
                } catch (err) {
                    if (err instanceof RepoNotFoundError) {
                        await emitClonesError({
                            format: opts.format,
                            kind: "repo-not-found",
                            message: err.message,
                            command: opts.apply ? "optimize --apply" : "optimize",
                            extra: { candidates: err.candidates },
                        });
                        console.error(err.message);
                        if (err.candidates.length > 0) {
                            console.error(`Repositories found: ${err.candidates.join(", ")}`);
                        }

                        process.exit(1);
                    }

                    throw err;
                }
            } else {
                const roots0 = resolveRoots(rootsArg ?? [], cfg.watchedDirs);
                roots = opts.nodeModules ? expandNodeModules(roots0) : roots0;
            }

            if (roots.length === 0) {
                log.warn("no roots resolved");
                await emitClonesError({
                    format: opts.format,
                    kind: "no-roots",
                    message: "No roots to optimize.",
                    command: opts.apply ? "optimize --apply" : "optimize",
                });
                console.error("No roots to optimize.");
                process.exit(2);
            }

            const resolvedMinReal = resolveMinReal(opts, DEFAULT_MIN_REAL);
            if ("error" in resolvedMinReal) {
                await invalidArguments(opts, resolvedMinReal.error);
                console.error(resolvedMinReal.error);
                process.exitCode = 1;
                return;
            }

            const minReal = resolvedMinReal.bytes ?? DEFAULT_MIN_REAL;

            const cacheParams = planCacheParams({
                roots,
                minSize: minReal,
                include,
                exclude: parseVariadic(opts.exclude),
                nodeModules: Boolean(opts.nodeModules),
                targets,
                worktreesOf: opts.worktreesOf ?? "",
            });

            // SIGINT/SIGTERM → abort scan within ~one 64 KB chunk. Mirrors
            // duplicates.ts so optimize's dry-run + --apply scan phases are
            // also interruptible. Without this the user can wait many seconds
            // for sync readSync to return on a large file.
            const controller = new AbortController();
            const onSigint = (): void => {
                if (!controller.signal.aborted) {
                    log.warn("SIGINT received, aborting optimize");
                    controller.abort(new Error("aborted by SIGINT"));
                }
            };
            process.on("SIGINT", onSigint);
            process.on("SIGTERM", onSigint);

            // Share the per-file metadata cache singleton with the duplicates
            // command. The cache only speeds up detection; runOptimize's
            // dedupeFile still byte-verifies before each clonefile (Safety
            // Contract invariant 1) so a stale cache row can't cause an
            // incorrect dedupe — at worst one extra streaming byte-compare.
            const fileCache = FileMetaCache.getInstance();
            const scanStartedAt = Date.now();
            // Taken before the scan so a root that changes mid-scan can never
            // match the stamp stored with the plan.
            const rootStamps = stampRoots(roots);

            try {
                for (const root of roots) {
                    await fileCache.loadScope(root);
                    await fileCache.loadDirScope(root);
                }
                log.info(
                    { scanStartedAt, roots, fileCacheSize: fileCache.size(), dirCacheSize: fileCache.dirSize() },
                    "optimize starting with FileMetaCache attached"
                );

                if (opts.apply) {
                    const stored = opts.cache === false ? null : await getCachedPlan(cacheParams);
                    // Root mtimes move only on a direct-child namespace change,
                    // so the members the plan names have to be re-stat'd too.
                    const cached =
                        stored !== null &&
                        stampsMatch(stored.rootStamps, rootStamps) &&
                        membersMatch(stored.memberStamps)
                            ? stored
                            : null;
                    if (stored !== null && cached === null) {
                        log.info({ roots: roots.length, ageMs: stored.ageMs }, "plan cache stale — rescanning");
                    }

                    const sets =
                        cached?.plan ??
                        (
                            await collapseDuplicates({
                                roots,
                                minSize: cacheParams.minSize,
                                include: cacheParams.include,
                                exclude: cacheParams.exclude,
                                ...(targets.length > 0 ? { pruneNames: [".git"] } : {}),
                                cache: fileCache,
                                signal: controller.signal,
                            })
                        ).sets;
                    const projected = sets.reduce((s, x) => s + x.reclaimable, 0);

                    if (isInteractive()) {
                        p.intro(pc.bgCyan(pc.black(" clones optimize --apply ")));
                        p.log.info(
                            `${sets.length} set(s) → clones · reclaim ${formatBytes(projected)} · ` +
                                "rewrites in place, content-verified"
                        );
                        const token = await p.text({
                            message: 'Type "apply" to proceed',
                            validate: (v) => (v === "apply" ? undefined : 'Type exactly "apply" or Ctrl-C'),
                            cancel: "back",
                        });

                        if (p.isCancel(token) || token !== "apply") {
                            p.cancel("Aborted — nothing was changed.");
                            process.exit(0);
                        }
                    } else if (!opts.yes) {
                        await emitClonesError({
                            format: opts.format,
                            kind: "confirm-required",
                            message: "optimize --apply requires confirmation. In non-interactive mode pass --yes.",
                            command: "optimize --apply",
                            extra: { sets: sets.length, projectedBytes: projected },
                        });
                        console.error("optimize --apply requires confirmation. In non-interactive mode pass --yes.");
                        console.error(
                            suggestCommand(toolCommand("macos", "clones", "optimize"), {
                                add: ["--apply", "--yes"],
                                subcommand: ["clones", "optimize"],
                            })
                        );
                        process.exit(1);
                    }

                    try {
                        const rep = runOptimize({
                            roots,
                            sets,
                            planCacheHit: Boolean(cached),
                            cache: fileCache,
                            ...(cached ? { planCacheAgeMs: cached.ageMs } : {}),
                        });
                        await printLn(resolveRenderer(resolveFormat(opts.format)).processReport(rep));
                        process.exitCode = rep.totals.errors > 0 ? 1 : 0;
                    } catch (err) {
                        if (err instanceof IntegrityError) {
                            await emitClonesError({
                                format: opts.format,
                                kind: "integrity",
                                message: `INTEGRITY ABORT: ${err.message}`,
                                command: "optimize --apply",
                            });
                            console.error(`INTEGRITY ABORT: ${err.message}`);
                            process.exit(1);
                        }

                        if (err instanceof CloneUnsupportedError) {
                            await emitClonesError({
                                format: opts.format,
                                kind: "clone-unsupported",
                                message: `Cannot --apply: ${err.message}`,
                                command: "optimize --apply",
                            });
                            console.error(`Cannot --apply: ${err.message}`);
                            process.exit(1);
                        }

                        throw err;
                    }

                    return;
                }

                const sets = (
                    await collapseDuplicates({
                        roots,
                        minSize: cacheParams.minSize,
                        include: cacheParams.include,
                        exclude: cacheParams.exclude,
                        ...(targets.length > 0 ? { pruneNames: [".git"] } : {}),
                        cache: fileCache,
                        signal: controller.signal,
                    })
                ).sets;
                await cachePlan(cacheParams, sets, rootStamps);
                await printLn(resolveRenderer(resolveFormat(opts.format)).processReport(dryRunReport(roots, sets)));
                process.exitCode = 0;
            } catch (err) {
                if (controller.signal.aborted) {
                    log.warn({ err }, "optimize aborted");
                    process.exitCode = 130;
                    return;
                }

                throw err;
            } finally {
                // Flush + prune-per-root + close the cache regardless of
                // success path so subsequent scans see this run's writes
                // and the WAL is released.
                try {
                    await fileCache.flush(scanStartedAt);
                    await fileCache.flushDir(scanStartedAt);
                    for (const root of roots) {
                        await fileCache.pruneScope(root, scanStartedAt);
                        await fileCache.pruneDirScope(root, scanStartedAt);
                    }
                } finally {
                    fileCache.close();
                }
                process.off("SIGINT", onSigint);
                process.off("SIGTERM", onSigint);
            }
        });

    return cmd;
}
