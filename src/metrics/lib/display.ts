import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { formatBytes } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import {
    type DimValue,
    type MetricCatalogEntry,
    type MetricCheckpoint,
    type MetricEventRow,
    type MetricEventsResult,
    type MetricKeepEntry,
    type MetricPruneResult,
    type MetricQueryResult,
    RATE_AGGREGATES,
} from "@genesiscz/utils/metrics/types";
import { createBoxTable, renderCliHeader, truncateDisplay } from "@genesiscz/utils/table";
import pc from "picocolors";

function number(value: number | null | undefined): string {
    if (value === null || value === undefined) {
        return pc.dim("-");
    }

    return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(2);
}

function groupCell(name: string, value: DimValue): string {
    if (name.startsWith("time:") && typeof value === "number") {
        return formatLocalDateTimeStamp(value, { seconds: false });
    }

    return value === null ? pc.dim("null") : String(value);
}

function dimsText(dims: Record<string, DimValue>): string {
    return Object.entries(dims)
        .map(([name, value]) => `${name}=${value === null ? "null" : String(value)}`)
        .join(" ");
}

export function printQuery(result: MetricQueryResult): void {
    if (!result.known) {
        out.printlnErr(`No events for ${result.project} / ${result.metric} yet.`);
        return;
    }

    renderCliHeader(`${result.project} / ${result.metric}`, `${result.rows.length} rows · ${result.ms.toFixed(1)} ms`);
    // Grouped by checkpoint alone: each span and the per-day rates, since the spans differ in length.
    const spans = result.rows.some((row) => row.span);
    const rates = spans ? RATE_AGGREGATES.filter((name) => result.aggregates.includes(name)) : [];
    const table = createBoxTable([
        ...result.groupBy,
        ...(spans ? ["from", "to", "days"] : []),
        ...result.aggregates,
        ...(result.context ?? []).map((name) => (result.contextMax?.includes(name) ? `max ${name}` : `Σ ${name}`)),
        ...rates.map((name) => `${name}/day`),
    ]);

    for (const row of result.rows) {
        table.push([
            ...result.groupBy.map((name) => groupCell(name, row.group[name] ?? null)),
            ...(spans
                ? [
                      row.span ? formatLocalDateTimeStamp(row.span.from, { seconds: false }) : "",
                      row.span ? formatLocalDateTimeStamp(row.span.to, { seconds: false }) : "",
                      row.span ? row.span.days.toFixed(2) : "",
                  ]
                : []),
            ...result.aggregates.map((aggregate) => number(row.values[aggregate])),
            ...(result.context ?? []).map((name) => number(row.context?.[name])),
            ...rates.map((name) => number(row.perDay?.[name])),
        ]);
    }

    out.println(table.toString());
    printNotes(result.notes);
}

/** What an answer over removed days cannot say exactly, under the table. */
function printNotes(notes: readonly string[] | undefined): void {
    for (const note of notes ?? []) {
        out.printlnErr(pc.dim(`note: ${note}`));
    }
}

/** "14 days (yours)" for a rule, "for ever (yours)" for one the owner switched off. */
function keepText(entry: MetricKeepEntry): string {
    if (entry.keep) {
        return `${entry.keep.days} days`;
    }

    return entry.user?.days === null ? "for ever" : "for ever (no rule)";
}

export function printKeepRules(rules: readonly MetricKeepEntry[]): void {
    if (rules.length === 0) {
        out.println("No metric has a keep rule: every event stays.");
        return;
    }

    renderCliHeader("Keep rules", "single events stay for the days shown, their daily totals for ever");
    const table = createBoxTable(["PROJECT", "METRIC", "SINGLE EVENTS", "SET BY", "TOTALS KEEP"]);

    for (const rule of rules) {
        table.push([
            rule.project,
            pc.white(rule.metric),
            keepText(rule),
            rule.user ? "you" : "producer",
            (rule.keep ?? rule.producer)?.dims.join(", ") ?? "",
        ]);
    }

    out.println(table.toString());
}

export function printPrune(result: MetricPruneResult, options: { before: string | undefined }): void {
    for (const metric of result.metrics) {
        const count = (action: string) => {
            const days = metric.days.filter((day) => day.action === action);
            const events = days.reduce((sum, day) => sum + day.events, 0);
            return days.length
                ? `${action} ${days.length} day(s) ${days[0]?.day}..${days[days.length - 1]?.day} (${events.toLocaleString("en-US")} events)`
                : undefined;
        };
        const parts = ["total", "remove", "late"].map(count).filter((part) => part !== undefined);
        out.println(`${metric.project} / ${metric.metric}: ${parts.join("; ")}`);
    }

    const verb = result.dryRun ? "Would move" : "Moved";
    out.printlnErr(`${verb} ${result.moved.toLocaleString("en-US")} single events into daily totals.`);

    if (options.before !== undefined) {
        const older = result.dryRun ? "Would delete" : "Deleted";
        out.printlnErr(
            `${older} ${result.removed.toLocaleString("en-US")} events older than ${options.before} of metrics without a rule.`
        );
    }

    for (const failure of result.failed) {
        out.printlnErr(
            pc.red(`${failure.project} / ${failure.metric} ${failure.day}: ${failure.message}. Its events stay.`)
        );
    }

    if (result.compact) {
        const { done, freedBytes, sizeBytes, reason } = result.compact;
        out.printlnErr(
            done
                ? `Rebuilt the file: ${formatBytes(freedBytes)} freed, ${formatBytes(sizeBytes)} now.`
                : `The file was not rebuilt: ${reason}.`
        );
    }
}

function contextText(row: MetricEventRow): string {
    if (row.context === undefined) {
        return "";
    }

    const text = typeof row.context === "string" ? row.context : SafeJSON.stringify(row.context, { strict: true });
    return truncateDisplay(text.replace(/\s+/g, " "), 80);
}

export function eventLine(row: {
    at: number;
    value: number;
    dims: Record<string, DimValue>;
    context?: unknown;
    checkpoint?: string;
}) {
    const checkpoint = row.checkpoint === undefined ? "" : `${pc.cyan(`[${row.checkpoint}]`)}  `;
    return `${pc.dim(formatLocalDateTimeStamp(row.at))}  ${pc.white(number(row.value).padStart(8))}  ${checkpoint}${dimsText(row.dims)}`;
}

export function printEvents(result: MetricEventsResult): void {
    if (!result.known) {
        out.printlnErr(`No events for ${result.project} / ${result.metric} yet.`);
        return;
    }

    renderCliHeader(`${result.project} / ${result.metric}`, `${result.rows.length} newest events`);

    for (const row of result.rows) {
        out.println(eventLine(row));
        const context = contextText(row);

        if (context) {
            out.println(`    ${pc.dim(context)}`);
        }
    }

    printNotes(result.notes);
}

export function printCatalog(entries: readonly MetricCatalogEntry[], note: string): void {
    renderCliHeader("Metrics", note);
    const table = createBoxTable(["PROJECT", "METRIC", "UNIT", "EVENTS", "FIRST", "LAST", "INDEXED DIMS"]);

    for (const entry of entries) {
        table.push([
            entry.project,
            pc.white(entry.metric),
            entry.unit ?? "",
            number(entry.count),
            entry.first ? formatLocalDateTimeStamp(entry.first, { seconds: false }) : "",
            entry.last ? formatLocalDateTimeStamp(entry.last, { seconds: false }) : "",
            entry.dims.join(", "),
        ]);
    }

    out.println(table.toString());
}

export function printCheckpoints(checkpoints: readonly MetricCheckpoint[], note: string): void {
    renderCliHeader("Checkpoints", note);
    const table = createBoxTable(["PROJECT", "NAME", "AT", "COMMIT", "REPO", "NOTE"]);

    for (const checkpoint of checkpoints) {
        table.push([
            checkpoint.project,
            pc.white(checkpoint.name),
            formatLocalDateTimeStamp(checkpoint.at, { seconds: false }),
            checkpoint.commit ? truncateDisplay(checkpoint.commit, 12) : "",
            checkpoint.repo ? truncateDisplay(checkpoint.repo, 30) : "",
            checkpoint.note ? truncateDisplay(checkpoint.note, 50) : "",
        ]);
    }

    out.println(table.toString());
}
