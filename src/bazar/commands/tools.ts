import {
    openReader,
    openWriter,
    parseCount,
    requestLogRootFor,
    resolveProfile,
    withRunLock,
} from "@app/bazar/commands/shared";
import { classifierInput, classifyListings, profileWithBands } from "@app/bazar/lib/engine/classify";
import { fetchDetails } from "@app/bazar/lib/engine/detail";
import { diffSnapshots } from "@app/bazar/lib/engine/snapshot-diff";
import { createStepContext } from "@app/bazar/lib/pipeline/context";
import { createRequestRecorder } from "@app/bazar/lib/pipeline/request-log";
import { classify, explainClassification } from "@app/bazar/lib/profiles/engine";
import { SOURCES } from "@app/bazar/lib/sources/index";
import { getListingByKey, parseListingKey } from "@app/bazar/lib/store/listings";
import { getRun, runForOutOfRunEvent } from "@app/bazar/lib/store/runs";
import type { ListingRow } from "@app/bazar/lib/store/schema";
import { readSnapshot } from "@app/bazar/lib/store/snapshots";
import { createSourceStateStore } from "@app/bazar/lib/store/source-state";
import type { Price } from "@app/bazar/lib/types";
import { out } from "@genesiscz/utils/logger";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import type { Command } from "commander";

const DETAIL_DEADLINE_MS = 2 * 60_000;

interface AuditRow extends ListingRow {
    verdict_class: string;
    ladder_stored: string | null;
    verdict_note: string | null;
}

interface DetailClassRow {
    class: string;
    likely: string | null;
    confidence: number;
    decidedBy: string;
    inputHash: string;
    flagsJson: string;
}

export function registerToolCommands(program: Command): void {
    program
        .command("detail")
        .description("Writer: fetch the full text of listings")
        .command("fetch <key>")
        .description("Fetch one listing's full description and seller key (paced), then classify it again")
        .option("--profile [id]", "profile")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(async (key: string, opts: { profile?: string | boolean; json?: boolean; db?: string }) => {
            const ctx = await resolveProfile({ given: opts.profile, subcommand: ["detail", "fetch"] });
            const parsed = parseListingKey(key);
            const source = parsed ? Object.values(SOURCES).find((s) => s.id === parsed.source) : undefined;

            if (!ctx) {
                return;
            }

            if (!parsed || !source) {
                out.log.error(`"${key}" is not a listing key of a known source (bazos:227301544).`);
                process.exitCode = 1;
                return;
            }

            const result = await withRunLock(async () => {
                const db = openWriter(opts.db);
                const recorder = createRequestRecorder({
                    root: requestLogRootFor(opts.db),
                    sql: db.raw,
                    enabled: ctx.config.global.requestLog.enabled,
                });
                const step = createStepContext({
                    source: source.id,
                    pacing: { ...source.defaults.pacing, ...ctx.config.sources[source.id]?.pacing },
                    store: createSourceStateStore(db.raw),
                    signal: AbortSignal.timeout(DETAIL_DEADLINE_MS),
                    recorder,
                    runId: runForOutOfRunEvent(db.raw),
                    timeoutMs: ctx.config.global.http.timeoutMs,
                });

                try {
                    const listing = getListingByKey(db.raw, key);
                    const runId = runForOutOfRunEvent(db.raw);

                    if (!listing || runId === null) {
                        return { ok: false as const, reason: listing ? "no run yet" : "unknown listing", stats: null };
                    }

                    const stats = await fetchDetails(
                        {
                            sql: db.raw,
                            source,
                            runId,
                            at: () => new Date().toISOString(),
                            targets: [{ sourceId: parsed.sourceId, url: listing.url }],
                            options: ctx.config.sources[source.id]?.options ?? source.defaults.options,
                        },
                        step
                    );
                    classifyListings({
                        sql: db.raw,
                        profileId: ctx.id,
                        profile: profileWithBands(ctx.profile, ctx.profileConfig.bands),
                        classify,
                        listingIds: stats.refreshedIds,
                        causeOf: () => "detail_fetched",
                        runId,
                        at: new Date().toISOString(),
                    });

                    if (stats.failed > 0 || stats.unknown > 0) {
                        const reason = stats.failed > 0 ? "the fetch failed" : "the source gave no answer";
                        return { ok: false as const, reason, stats };
                    }

                    const refreshed = getListingByKey(db.raw, key);
                    // The fetched text changes the input hash: a verdict must use this one, not the brief's.
                    const classification = refreshed
                        ? db.raw
                              .query<DetailClassRow, [number, string]>(
                                  "SELECT class, likely, confidence, decided_by AS decidedBy, input_hash AS inputHash, flags_json AS flagsJson FROM listing_class WHERE listing_id = ? AND profile = ?"
                              )
                              .get(refreshed.id, ctx.id)
                        : null;
                    return { ok: true as const, stats, listing: refreshed, classification };
                } finally {
                    await step.close();
                    await recorder.flush();
                    db.close();
                }
            });

            if (!result.ok) {
                process.exitCode = 1;
            }

            if (opts.json) {
                out.result(result);
                return;
            }

            if (!result.ok) {
                out.log.error(`${key}: ${result.reason}.`);
                return;
            }

            out.println(
                `${key}: fetched ${result.stats.fetched}, gone ${result.stats.gone}, unknown ${result.stats.unknown}, failed ${result.stats.failed}`
            );
        });

    program
        .command("diff")
        .description("Reader: compare one source's membership between two run snapshots (complete, full reads only)")
        .requiredOption("--source <id>", "source")
        .requiredOption("--from <run>", "older run id")
        .requiredOption("--to <run>", "newer run id")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action((opts: { source: string; from: string; to: string; json?: boolean; db?: string }) => {
            const from = parseCount({ flag: "--from", value: opts.from, min: 1 });
            const to = parseCount({ flag: "--to", value: opts.to, min: 1 });

            if (from === null || to === null) {
                return;
            }

            const db = openReader(opts.db);

            try {
                const runs = [getRun(db.raw, from), getRun(db.raw, to)];
                const missing = runs.find((r) => !r?.snapshot_path);

                if (missing !== undefined || !runs[0]?.snapshot_path || !runs[1]?.snapshot_path) {
                    out.log.error("Both runs must exist and have a snapshot file.");
                    process.exitCode = 1;
                    return;
                }

                const diff = diffSnapshots({
                    from: readSnapshot(runs[0].snapshot_path),
                    to: readSnapshot(runs[1].snapshot_path),
                    source: opts.source,
                });

                if (opts.json) {
                    out.result(diff);
                } else if (!diff.ok) {
                    out.log.error(`Refused: ${diff.reason}.`);
                } else {
                    for (const q of diff.queries) {
                        out.println(
                            `query ${q.queryKey}: +${q.added.length} -${q.removed.length}, ${q.priceChanged.length} price changes`
                        );
                        for (const id of q.added) {
                            out.println(`  + ${opts.source}:${id}`);
                        }

                        for (const id of q.removed) {
                            out.println(`  - ${opts.source}:${id}`);
                        }
                    }

                    for (const key of diff.unmatched.from) {
                        out.println(`not compared: query ${key} is only in run ${diff.fromRun}`);
                    }

                    for (const key of diff.unmatched.to) {
                        out.println(`not compared: query ${key} is only in run ${diff.toRun}`);
                    }
                }

                if (!diff.ok) {
                    process.exitCode = 2;
                }
            } finally {
                db.close();
            }
        });

    const ladder = program.command("ladder").description("Reader: the classification ladder");

    ladder
        .command("explain <title>")
        .description("Classify ad hoc text and show every rule that fired")
        .option("--profile [id]", "profile")
        .option("--price <czk>", "asking price in CZK")
        .option("--description <text>", "full description")
        .option("--json", "print JSON")
        .action(
            async (
                title: string,
                opts: { profile?: string | boolean; price?: string; description?: string; json?: boolean }
            ) => {
                const ctx = await resolveProfile({ given: opts.profile, subcommand: ["ladder", "explain"] });

                const czk =
                    opts.price === undefined ? null : parseCount({ flag: "--price", value: opts.price, min: 0 });

                if (!ctx || (opts.price !== undefined && czk === null)) {
                    return;
                }

                const price: Price = czk === null ? { kind: "unknown" } : { kind: "exact", czk };
                const result = explainClassification(profileWithBands(ctx.profile, ctx.profileConfig.bands), {
                    title,
                    description: opts.description ?? null,
                    descriptionComplete: opts.description !== undefined,
                    attributes: {},
                    price,
                });

                if (opts.json) {
                    out.result(result);
                    return;
                }

                const c = result.classification;
                out.println(
                    `${c.class} (${c.confidence}, ${c.ruleId})${c.likely ? ` likely ${c.likely}` : ""}${c.flags.length ? ` flags ${c.flags.join(", ")}` : ""}`
                );

                for (const row of result.rows) {
                    out.println(
                        `  ${row.tier} ${row.rule} ${row.outcome}: "${row.quote}" -> ${row.means} (${row.reason})`
                    );
                }
            }
        );

    ladder
        .command("audit")
        .description("Listings where the ladder and a verdict disagree: the work list for the next rule")
        .option("--profile [id]", "profile")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(async (opts: { profile?: string | boolean; json?: boolean; db?: string }) => {
            const ctx = await resolveProfile({ given: opts.profile, subcommand: ["ladder", "audit"] });

            if (!ctx) {
                return;
            }

            const db = openReader(opts.db);

            try {
                // Every verdict row, filtered by the ladder's answer today: the stored ladder class can be stale.
                const rows = db.raw
                    .query<AuditRow, [string]>(
                        `SELECT l.*, lc.class AS verdict_class, lc.ladder_class AS ladder_stored, lc.note AS verdict_note
                         FROM listing_class lc JOIN listings l ON l.id = lc.listing_id
                         WHERE lc.profile = ? AND lc.decided_by = 'verdict' ORDER BY l.id DESC`
                    )
                    .all(ctx.id);
                const profile = profileWithBands(ctx.profile, ctx.profileConfig.bands);
                const audit = rows
                    .map((r) => ({
                        key: `${r.source}:${r.source_id}`,
                        title: r.title,
                        verdict: r.verdict_class,
                        ladderStored: r.ladder_stored,
                        ladderNow: classify(profile, classifierInput(r)).class,
                        note: r.verdict_note,
                    }))
                    .filter((a) => a.ladderNow !== a.verdict);

                if (opts.json) {
                    out.result({ audit });
                    return;
                }

                for (const a of audit) {
                    out.println(
                        `${a.key}: verdict ${a.verdict}, ladder ${a.ladderNow}  ${escapeTerminalControls(a.title)}`
                    );
                }

                out.println(`${audit.length} disagreements`);
            } finally {
                db.close();
            }
        });
}
