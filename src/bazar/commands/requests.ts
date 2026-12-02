import { localTime, openReader, parseCount } from "@app/bazar/commands/shared";
import { readRequestFile } from "@app/bazar/lib/pipeline/request-log";
import { requireDuration } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";

interface RequestRow {
    id: number;
    at: string;
    run_id: number | null;
    source: string;
    transport: string | null;
    sent: number;
    url: string;
    status: number | null;
    duration_ms: number;
    error: string | null;
    response_bytes: number;
    file: string;
}

type Binding = string | number;

/** Reader: the request log index (every fetch, logged in full). The bodies are in each row's file. */
export function registerRequestCommands(program: Command): void {
    const requests = program
        .command("requests")
        .description(
            "Reader: every fetch request with status, timing and error; 'requests show <id>' prints one in full"
        )
        .option("--since <duration>", "only requests newer than this (30m, 2h, 1d)", "1d")
        .option("--run <id>", "only the requests of one run")
        .option("--source <id>", "only one source")
        .option("--errors", "only failed, refused or non-2xx requests")
        .option("--limit <n>", "how many rows, newest first", "50")
        .option("--json", "print JSON")
        .option("--db <path>", "database path")
        .action(
            (opts: {
                since: string;
                run?: string;
                source?: string;
                errors?: boolean;
                limit: string;
                json?: boolean;
                db?: string;
            }) => {
                const limit = parseCount({ flag: "--limit", value: opts.limit, min: 1 });
                const runId = opts.run === undefined ? null : parseCount({ flag: "--run", value: opts.run, min: 1 });

                if (limit === null || (opts.run !== undefined && runId === null)) {
                    return;
                }

                const where: string[] = [];
                const params: Binding[] = [];

                if (runId !== null) {
                    where.push("run_id = ?");
                    params.push(runId);
                } else {
                    where.push("at >= ?");
                    params.push(new Date(Date.now() - requireDuration(opts.since)).toISOString());
                }

                if (opts.source) {
                    where.push("source = ?");
                    params.push(opts.source);
                }

                if (opts.errors) {
                    where.push("(error IS NOT NULL OR sent = 0 OR status IS NULL OR status < 200 OR status >= 300)");
                }

                params.push(limit);
                const db = openReader(opts.db);

                try {
                    const rows = db.raw
                        .query<RequestRow, Binding[]>(
                            `SELECT * FROM requests WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`
                        )
                        .all(...params);

                    if (opts.json) {
                        out.result({ requests: rows });
                        return;
                    }

                    const table = createBoxTable(["ID", "AT", "RUN", "SOURCE", "VIA", "STATUS", "MS", "BYTES", "URL"]);

                    for (const r of rows) {
                        const status =
                            r.sent === 0 ? "refused" : r.error ? (r.error.split(":")[0] ?? "error") : String(r.status);
                        table.push([
                            String(r.id),
                            localTime(r.at),
                            r.run_id === null ? "-" : String(r.run_id),
                            r.source,
                            r.transport ?? "-",
                            status,
                            String(r.duration_ms),
                            String(r.response_bytes),
                            escapeTerminalControls(r.url.length > 90 ? `${r.url.slice(0, 87)}...` : r.url),
                        ]);
                    }

                    out.println(table.toString());
                    out.println("Full request and response: tools bazar requests show <id>");
                } finally {
                    db.close();
                }
            }
        );

    requests
        .command("show <ref>")
        .description("Print one logged request in full: request headers, response status, headers and body, error")
        .option("--json", "print the stored entry as JSON")
        .option("--db <path>", "database path")
        .action((ref: string, opts: { json?: boolean; db?: string }) => {
            let file = ref;

            if (/^\d+$/.test(ref)) {
                const db = openReader(opts.db);

                try {
                    const row = db.raw
                        .query<{ file: string }, [number]>("SELECT file FROM requests WHERE id = ?")
                        .get(Number.parseInt(ref, 10));

                    if (!row) {
                        out.log.error(`No logged request with id ${ref}.`);
                        process.exitCode = 1;
                        return;
                    }

                    file = row.file;
                } finally {
                    db.close();
                }
            }

            const entry = readRequestFile(file);

            if (opts.json) {
                out.result({ file, ...entry });
                return;
            }

            // A logged request holds remote text: control characters are shown escaped, never sent to the terminal.
            // --json keeps the stored entry as it is.
            const safe = escapeTerminalControls;
            out.println(`${safe(entry.request.method)} ${safe(entry.request.url)}`);
            out.println(
                `at ${localTime(entry.at)}  source ${entry.source}  run ${entry.runId ?? "-"}  via ${entry.transport ?? "-"}  ${entry.durationMs} ms`
            );

            for (const [name, value] of Object.entries(entry.request.headers)) {
                out.println(`> ${safe(name)}: ${safe(value)}`);
            }

            if (entry.note) {
                out.println(`note: ${safe(entry.note)}`);
            }

            if (entry.error) {
                out.println(`error: ${safe(entry.error.name)}: ${safe(entry.error.message)}`);
            }

            if (entry.response) {
                out.println(`< HTTP ${entry.response.status}`);

                for (const [name, value] of Object.entries(entry.response.headers)) {
                    out.println(`< ${safe(name)}: ${safe(value)}`);
                }

                out.println("");
                out.print(entry.response.body.split("\n").map(safe).join("\n"));
                out.println("");
            }
        });
}
