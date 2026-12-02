import { openWriter, parseList, resolveProfile, withRunLock } from "@app/bazar/commands/shared";
import { classify } from "@app/bazar/lib/profiles/engine";
import { deleteCursor } from "@app/bazar/lib/store/cursors";
import { getListingByKey } from "@app/bazar/lib/store/listings";
import {
    ackCursor,
    applyVerdicts,
    currentInputHash,
    parseVerdictRows,
    type VerdictInputRow,
    type VerdictRowResult,
} from "@app/bazar/lib/verdict";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";

/** A whole non-negative number, or null: Number.parseInt would read "17x" as 17. */
function parseId(value: string): number | null {
    const id = /^\d+$/.test(value) ? Number(value) : Number.NaN;
    return Number.isSafeInteger(id) ? id : null;
}

function printResults({
    results,
    json,
    errors = [],
}: {
    results: readonly VerdictRowResult[];
    json: boolean | undefined;
    errors?: readonly string[];
}): void {
    const refused = results.filter((r) => r.status === "refused").length;

    if (json) {
        out.result({ results, errors, applied: results.length - refused, refused });
    } else {
        for (const r of results) {
            out.println(
                r.status === "applied"
                    ? `${r.key}: ${r.from ?? "-"} -> ${r.to}${r.reclassified ? " (reclassified)" : ""}`
                    : `${r.key}: refused, ${r.reason}${r.expectedInputHash ? ` (current inputHash ${r.expectedInputHash})` : ""}`
            );
        }

        for (const e of errors) {
            out.println(`skipped: ${e}`);
        }
    }

    if (refused > 0 || errors.length > 0) {
        process.exitCode = 2;
    }
}

export function registerVerdictCommands(program: Command): void {
    const verdict = program.command("verdict").description("Writer: classes decided by an agent or the user");

    verdict
        .command("apply")
        .description("Apply a JSON file of verdicts; a row whose inputHash no longer matches is refused per row")
        .requiredOption("--file <path>", 'JSON array: [{ "key", "inputHash", "class", "flags", "note" }]')
        .option("--profile [id]", "profile")
        .option("--author <author>", "user or agent:<model id>", "user")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(
            async (opts: { file: string; profile?: string | boolean; author: string; json?: boolean; db?: string }) => {
                const ctx = await resolveProfile({ given: opts.profile, subcommand: ["verdict", "apply"] });

                if (!ctx) {
                    return;
                }

                const parsed = parseVerdictRows(SafeJSON.parse(await Bun.file(opts.file).text(), { strict: true }));
                const results = await withRunLock(async () => {
                    const db = openWriter(opts.db);

                    try {
                        return applyVerdicts({
                            sql: db.raw,
                            profileId: ctx.id,
                            profile: ctx.profile,
                            classify,
                            author: opts.author,
                            rows: parsed.rows,
                            now: new Date(),
                        });
                    } finally {
                        db.close();
                    }
                });
                printResults({ results, json: opts.json, errors: parsed.errors });
            }
        );

    verdict
        .command("set <key>")
        .description("Set the class of one listing as judged on its current text")
        .requiredOption("--class <class>", "the class")
        .option("--profile [id]", "profile")
        .option("--flags <flags>", "comma list of flags")
        .option("--note <text>", "why; quote the listing")
        .option("--author <author>", "user or agent:<model id>", "user")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(
            async (
                key: string,
                opts: {
                    class: string;
                    profile?: string | boolean;
                    flags?: string;
                    note?: string;
                    author: string;
                    json?: boolean;
                    db?: string;
                }
            ) => {
                const ctx = await resolveProfile({ given: opts.profile, subcommand: ["verdict", "set"] });

                if (!ctx) {
                    return;
                }

                const results = await withRunLock(async () => {
                    const db = openWriter(opts.db);

                    try {
                        const listing = getListingByKey(db.raw, key);
                        const row: VerdictInputRow = {
                            key,
                            inputHash: listing ? currentInputHash({ classify, profile: ctx.profile, listing }) : "",
                            class: opts.class,
                            flags: parseList(opts.flags),
                            note: opts.note,
                        };
                        return applyVerdicts({
                            sql: db.raw,
                            profileId: ctx.id,
                            profile: ctx.profile,
                            classify,
                            author: opts.author,
                            rows: [row],
                            now: new Date(),
                        });
                    } finally {
                        db.close();
                    }
                });
                printResults({ results, json: opts.json });
            }
        );

    const cursor = program.command("cursor").description("Writer: move or reset a consumer's window cursor");

    cursor
        .command("ack <name>")
        .description("The next --cursor window starts after this event (or after the last event of this run)")
        .option("--event <id>", "the last event id the consumer read (the brief's next.ack)")
        .option("--run <id>", "acknowledge every event up to the end of this finished run")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(async (name: string, opts: { event?: string; run?: string; json?: boolean; db?: string }) => {
            if ((opts.event === undefined) === (opts.run === undefined)) {
                out.log.error("Pass exactly one of --event <id> or --run <id>.");
                process.exitCode = 1;
                return;
            }

            const eventId = opts.event === undefined ? undefined : parseId(opts.event);
            const runId = opts.run === undefined ? undefined : parseId(opts.run);

            if (eventId === null || runId === null) {
                out.log.error(
                    `${eventId === null ? "--event" : "--run"} takes a whole event or run id, got "${opts.event ?? opts.run}".`
                );
                process.exitCode = 1;
                return;
            }

            const result = await withRunLock(async () => {
                const db = openWriter(opts.db);

                try {
                    return ackCursor(db.raw, {
                        name,
                        eventId,
                        runId,
                        now: new Date(),
                    });
                } finally {
                    db.close();
                }
            });

            if (opts.json) {
                out.result(result);
                return;
            }

            out.println(`Cursor ${result.name} now after event ${result.lastEventId}.`);
        });

    cursor
        .command("reset <name>")
        .description("Forget a cursor: its next window starts from the first event")
        .option("--db <path>", "database path")
        .action(async (name: string, opts: { db?: string }) => {
            const removed = await withRunLock(async () => {
                const db = openWriter(opts.db);

                try {
                    return deleteCursor(db.raw, name);
                } finally {
                    db.close();
                }
            });
            out.println(removed ? `Cursor ${name} reset.` : `Cursor ${name} did not exist.`);
        });
}
