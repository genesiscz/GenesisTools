import { resolve } from "node:path";
import {
    localTime,
    openReader,
    parseCount,
    parseList,
    resolveProfile,
    type WindowFlags,
    windowFromFlags,
} from "@app/bazar/commands/shared";
import { BriefBudgetError, buildBrief, DEFAULT_BRIEF_MAX_BYTES } from "@app/bazar/lib/brief";
import { netChanges, readChanges, resolveWindow, windowCoverage } from "@app/bazar/lib/engine/windows";
import { formatPrice } from "@app/bazar/lib/notify/render";
import { SOURCES } from "@app/bazar/lib/sources/index";
import { getEffectiveClass } from "@app/bazar/lib/store/classifications";
import type { Sql } from "@app/bazar/lib/store/db";
import { eventsOfListing } from "@app/bazar/lib/store/events";
import { fromJson } from "@app/bazar/lib/store/json";
import { getListingByKey, listingKey, listListings, rowPrice } from "@app/bazar/lib/store/listings";
import { listRuns, readsOfRuns } from "@app/bazar/lib/store/runs";
import type { ListingState } from "@app/bazar/lib/store/schema";
import { listSourceStates } from "@app/bazar/lib/store/source-state";
import { verdictsOf } from "@app/bazar/lib/store/verdicts";
import { EVENT_KINDS, type EventKind } from "@app/bazar/lib/types";
import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { out } from "@genesiscz/utils/logger";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";

const STATES: readonly ListingState[] = ["active", "missing", "gone"];

/** Event counts per kind for each run of a page, in one query. */
function eventCountsOfRuns(sql: Sql, runIds: readonly number[]): Map<number, Record<string, number>> {
    const counts = new Map<number, Record<string, number>>();

    if (runIds.length === 0) {
        return counts;
    }

    for (let i = 0; i < runIds.length; i += 500) {
        const chunk = runIds.slice(i, i + 500);
        const rows = sql
            .query<{ run_id: number; kind: string; n: number }, number[]>(
                `SELECT run_id, kind, COUNT(*) AS n FROM events WHERE run_id IN (${chunk.map(() => "?").join(", ")})
                 GROUP BY run_id, kind`
            )
            .all(...chunk);

        for (const row of rows) {
            const forRun = counts.get(row.run_id) ?? {};
            forRun[row.kind] = row.n;
            counts.set(row.run_id, forRun);
        }
    }

    return counts;
}

function addWindowFlags(command: Command): Command {
    return command
        .option("--cursor <name>", "events after the cursor's last acknowledged event")
        .option("--runs <n>", "the events of the newest N finished runs")
        .option("--since <when>", "runs finished after a duration ago (36h) or a time")
        .option("--since-run <id>", "runs after this run id");
}

interface BriefOptions extends WindowFlags {
    profile?: string | boolean;
    save?: boolean;
    maxBytes: string;
    json?: boolean;
    db?: string;
}

interface ChangesOptions extends WindowFlags {
    profile?: string | boolean;
    byRun?: boolean;
    kind?: string;
    class?: string;
    limit: string;
    json?: boolean;
    db?: string;
}

export function registerReadCommands(program: Command): void {
    addWindowFlags(
        program
            .command("brief")
            .description(
                "Reader: with --json the agent's bounded JSON (coverage, changes, needsVerdict, watch, listings, next); without it a short summary"
            )
            .option("--profile [id]", "profile")
            .option("--save", "also write the full brief file and return its path")
            .option(
                "--max-bytes <n>",
                `stdout bound of the --json output (at most ${DEFAULT_BRIEF_MAX_BYTES})`,
                String(DEFAULT_BRIEF_MAX_BYTES)
            )
            .option("--json", "print the bounded JSON brief (the agent contract)")
            .option("--db <path>", "database path")
    ).action(async (opts: BriefOptions) => {
        const ctx = await resolveProfile({ given: opts.profile, subcommand: ["brief"] });
        const now = new Date();
        const window = windowFromFlags(opts, { mode: "runs", n: 1 }, now);
        const maxBytes = parseCount({
            flag: "--max-bytes",
            value: opts.maxBytes,
            min: 1,
            max: DEFAULT_BRIEF_MAX_BYTES,
        });

        if (!ctx || !window || maxBytes === null) {
            return;
        }

        const db = openReader(opts.db);

        try {
            let built: ReturnType<typeof buildBrief>;

            try {
                built = buildBrief({
                    sql: db.raw,
                    profileId: ctx.id,
                    profile: ctx.profile,
                    targets: ctx.targets,
                    window,
                    sources: ctx.sources,
                    maxBytes,
                    now,
                    save: opts.save,
                    db: opts.db === undefined ? undefined : resolve(opts.db),
                });
            } catch (err) {
                if (!(err instanceof BriefBudgetError)) {
                    throw err;
                }

                out.log.error(`${err.message} Raise --max-bytes or narrow the window.`);
                process.exitCode = 1;
                return;
            }

            const { brief, bytes } = built;

            if (opts.json) {
                out.result(brief);
                return;
            }

            out.println(
                `Window ${brief.window.mode}: runs ${brief.window.baselineRunId + 1}..${brief.window.headRunId} (${brief.window.runs} runs), ${bytes} bytes`
            );

            for (const [source, c] of Object.entries(brief.coverage)) {
                out.println(
                    `  ${source.padEnd(8)} removals ${c.removalsKnown.padEnd(6)} last ${c.lastStatus ?? "-"}, ${c.completeReads}/${c.reads} complete`
                );
            }

            for (const change of brief.changes) {
                const l = brief.listings[change.key];
                out.println(
                    `  ${change.net.padEnd(14)} ${(l?.class ?? "-").padEnd(14)} ${l ? formatPrice(l.price) : ""}  ${escapeTerminalControls(l?.title ?? change.key)}`
                );
            }

            out.println(
                `needsVerdict ${brief.needsVerdict.length}, watch ${brief.watch.length}${brief.briefPath ? `, full brief ${brief.briefPath}` : ""}`
            );

            if (brief.eventsCapped) {
                out.log.warn(
                    "The window holds more events than one brief reads; acknowledge and read again for the rest."
                );
            }

            if (brief.next.ack) {
                out.println(`Next: ${brief.next.ack}`);
            }

            if (brief.agentInstructions) {
                outputAgentInstructions({ ...brief.agentInstructions, stop: false });
            }
        } finally {
            db.close();
        }
    });

    addWindowFlags(
        program
            .command("changes")
            .description("Reader: raw and net events of a window")
            .option("--profile [id]", "profile")
            .option("--by-run", "group the raw events by run")
            .option("--kind <kinds>", `only these kinds (${EVENT_KINDS.join(", ")})`)
            .option("--class <classes>", "only these classes (at event time or now)")
            .option("--limit <n>", "row bound", "500")
            .option("--json", "print JSON")
            .option("--db <path>", "database path")
    ).action(async (opts: ChangesOptions) => {
        const ctx = await resolveProfile({ given: opts.profile, subcommand: ["changes"] });
        const now = new Date();
        const spec = windowFromFlags(opts, { mode: "runs", n: 1 }, now);
        const limit = parseCount({ flag: "--limit", value: opts.limit, min: 1 });

        if (!ctx || !spec || limit === null) {
            return;
        }

        const kinds = parseList(opts.kind);
        const badKinds = (kinds ?? []).filter((k) => !EVENT_KINDS.some((e) => e === k));

        if (badKinds.length > 0) {
            out.log.error(`Unknown event kind: ${badKinds.join(", ")}. Known: ${EVENT_KINDS.join(", ")}`);
            process.exitCode = 1;
            return;
        }

        const db = openReader(opts.db);

        try {
            const window = resolveWindow(db.raw, spec);
            const changes = readChanges(db.raw, {
                window,
                profile: ctx.id,
                kinds: kinds?.filter((k): k is EventKind => EVENT_KINDS.some((e) => e === k)),
                classes: parseList(opts.class),
                limit,
            });
            const net = netChanges(changes.events);
            const coverage = windowCoverage(db.raw, { window, sources: ctx.sources, now });
            const byRun = opts.byRun ? groupByRun(changes.events) : undefined;

            if (opts.json) {
                out.result({ window, coverage, events: changes.events, byRun, net, hasMore: changes.hasMore });
                return;
            }

            if (byRun) {
                for (const [runId, events] of Object.entries(byRun)) {
                    out.println(`run ${runId}: ${events.length} events`);

                    for (const e of events) {
                        out.println(
                            `  #${e.id} ${e.kind.padEnd(14)} ${(e.class_at_event ?? "-").padEnd(14)} ${e.source}:${e.source_id}`
                        );
                    }
                }
            } else {
                for (const entry of net) {
                    out.println(
                        `${entry.net.padEnd(14)} ${(entry.classAtEvent ?? "-").padEnd(14)} ${entry.key}  run ${entry.runId}${entry.steps ? ` (${entry.steps} steps)` : ""}`
                    );
                }
            }

            out.println(
                `${changes.events.length} events, ${net.length} listings${changes.hasMore ? " (cut at --limit)" : ""}`
            );
        } finally {
            db.close();
        }
    });

    program
        .command("runs")
        .description("Reader: runs with status per source and event counts per kind")
        .option("--last <n>", "how many runs", "10")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action((opts: { last: string; json?: boolean; db?: string }) => {
            const last = parseCount({ flag: "--last", value: opts.last, min: 1 });

            if (last === null) {
                return;
            }

            const db = openReader(opts.db);

            try {
                // Two queries for the whole page, not two per run: --last has no upper bound.
                const runs = listRuns(db.raw, last);
                const runIds = runs.map((run) => run.id);
                const readsByRun = new Map<number, ReturnType<typeof readsOfRuns>>();
                const eventsByRun = eventCountsOfRuns(db.raw, runIds);
                const reads = readsOfRuns(db.raw, runIds).sort(
                    (a, b) => a.source.localeCompare(b.source) || a.query_id - b.query_id
                );

                for (const read of reads) {
                    readsByRun.set(read.run_id, [...(readsByRun.get(read.run_id) ?? []), read]);
                }

                const rows = runs.map((run) => ({
                    ...run,
                    reads: (readsByRun.get(run.id) ?? []).map((r) => ({
                        source: r.source,
                        status: r.status,
                        depth: r.depth,
                        complete: r.complete === 1,
                        rows: r.rows_seen,
                    })),
                    events: eventsByRun.get(run.id) ?? {},
                }));

                if (opts.json) {
                    out.result({ runs: rows });
                    return;
                }

                const table = createBoxTable(["RUN", "STARTED", "STATE", "TRIGGER", "READS", "EVENTS"]);

                for (const run of rows) {
                    table.push([
                        String(run.id),
                        localTime(run.started_at),
                        run.finished_at ? "finished" : "unfinished",
                        run.trigger,
                        run.reads.map((r) => `${r.source}:${r.status}${r.complete ? "*" : ""}`).join(" "),
                        Object.entries(run.events)
                            .map(([k, n]) => `${k} ${n}`)
                            .join(", "),
                    ]);
                }

                out.println(table.toString());
                out.println("* = complete read");
            } finally {
                db.close();
            }
        });

    program
        .command("show <key>")
        .description("Reader: one listing with its class, events and verdicts (key: bazos:900000112)")
        .option("--profile [id]", "profile")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(async (key: string, opts: { profile?: string | boolean; json?: boolean; db?: string }) => {
            const ctx = await resolveProfile({ given: opts.profile, subcommand: ["show"] });

            if (!ctx) {
                return;
            }

            const db = openReader(opts.db);

            try {
                const listing = getListingByKey(db.raw, key);

                if (!listing) {
                    out.log.error(`No listing ${key}.`);
                    process.exitCode = 1;
                    return;
                }

                const cls = getEffectiveClass(db.raw, listing.id, ctx.id);
                const events = eventsOfListing(db.raw, listing.id, 200).map((e) => ({
                    ...e,
                    old: fromJson(e.old_json),
                    new: fromJson(e.new_json),
                }));
                const verdicts = verdictsOf(db.raw, listing.id, ctx.id);

                if (opts.json) {
                    out.result({ key, listing, class: cls, events, verdicts });
                    return;
                }

                // Title, locality and URL are seller text: control characters are shown escaped.
                const safe = escapeTerminalControls;
                out.println(`${key}  ${safe(listing.title)}`);
                out.println(
                    `  ${formatPrice(rowPrice(listing))} · ${listing.availability} · ${listing.state} · ${safe(listing.locality ?? "-")}`
                );
                out.println(`  ${safe(listing.url)}`);
                out.println(
                    `  class ${cls?.class ?? "-"} (${cls?.decided_by ?? "-"}, ${cls?.confidence ?? "-"}, ${cls?.rule_id ?? "-"})`
                );

                for (const e of events) {
                    out.println(`  #${e.id} run ${e.run_id} ${localTime(e.at)} ${e.kind}`);
                }

                for (const v of verdicts) {
                    out.println(`  verdict #${v.id} ${v.class} by ${safe(v.author)} ${safe(v.note ?? "")}`);
                }
            } finally {
                db.close();
            }
        });

    program
        .command("listings")
        .description("Reader: current listings with their class, cheapest first")
        .option("--profile [id]", "profile")
        .option("--class <classes>", "only these classes")
        .option("--state <states>", `only these states (${STATES.join(", ")})`, "active")
        .option("--source <id>", "one source")
        .option("--limit <n>", "row bound", "100")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(
            async (opts: {
                profile?: string | boolean;
                class?: string;
                state: string;
                source?: string;
                limit: string;
                json?: boolean;
                db?: string;
            }) => {
                const ctx = await resolveProfile({ given: opts.profile, subcommand: ["listings"] });
                const limit = parseCount({ flag: "--limit", value: opts.limit, min: 1 });

                if (!ctx || limit === null) {
                    return;
                }

                const stateList = parseList(opts.state) ?? [];
                const badStates = stateList.filter((s) => !STATES.some((v) => v === s));

                if (badStates.length > 0) {
                    out.log.error(`Unknown listing state: ${badStates.join(", ")}. Known: ${STATES.join(", ")}`);
                    process.exitCode = 1;
                    return;
                }

                const states = stateList.filter((s): s is ListingState => STATES.some((v) => v === s));
                const db = openReader(opts.db);

                try {
                    const rows = listListings(db.raw, {
                        profile: ctx.id,
                        classes: parseList(opts.class),
                        states,
                        source: opts.source,
                        limit,
                    });

                    if (opts.json) {
                        out.result({ listings: rows.map((r) => ({ key: listingKey(r), ...r })) });
                        return;
                    }

                    const table = createBoxTable(["KEY", "CLASS", "PRICE", "STATE", "TITLE"]);

                    for (const r of rows) {
                        table.push([
                            listingKey(r),
                            r.class ?? "-",
                            formatPrice(rowPrice(r)),
                            r.state,
                            escapeTerminalControls(r.title.slice(0, 60)),
                        ]);
                    }

                    out.println(table.toString());
                } finally {
                    db.close();
                }
            }
        );

    program
        .command("sources")
        .description("Reader: sources, routes as step kinds, facts, robots policy and cooldown state")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(async (opts: { json?: boolean; db?: string }) => {
            const ctx = await resolveProfile({ given: undefined, subcommand: ["sources"] });
            const db = openReader(opts.db);

            try {
                const states = new Map(listSourceStates(db.raw).map((s) => [s.source, s]));
                const rows = Object.values(SOURCES).map((s) => ({
                    id: s.id,
                    label: s.label,
                    lifecycle: s.lifecycle,
                    enabled: ctx?.config.sources[s.id]?.enabled ?? true,
                    routes: Object.fromEntries(s.routeNames.map((r) => [r, (s.routeKinds[r] ?? []).join(" -> ")])),
                    defaultRoute: s.defaultRoute,
                    facts: s.facts,
                    policy: s.policy,
                    state: states.get(s.id) ?? null,
                }));

                if (opts.json) {
                    out.result({ sources: rows });
                    return;
                }

                for (const s of rows) {
                    out.println(`${s.id} (${s.label}, ${s.lifecycle}) ${s.enabled ? "enabled" : "disabled"}`);

                    for (const [route, kinds] of Object.entries(s.routes)) {
                        out.println(`  ${s.id}.${route}${route === s.defaultRoute ? " (default)" : ""}: ${kinds}`);
                    }

                    out.println(`  robots ${s.policy.robots} (checked ${s.policy.checkedAt}): ${s.policy.note}`);
                    out.println(
                        `  facts ${
                            Object.entries(s.facts)
                                .filter(([, v]) => v === true)
                                .map(([k]) => k)
                                .join(", ") || "-"
                        }`
                    );

                    if (s.state?.cooldown_until && Date.parse(s.state.cooldown_until) > Date.now()) {
                        out.println(`  cooldown until ${localTime(s.state.cooldown_until)}`);
                    }
                }
            } finally {
                db.close();
            }
        });
}

function groupByRun<T extends { run_id: number }>(events: readonly T[]): Record<string, T[]> {
    const out: Record<string, T[]> = {};

    for (const e of events) {
        const key = String(e.run_id);
        const group = out[key] ?? [];
        group.push(e);
        out[key] = group;
    }

    return out;
}
