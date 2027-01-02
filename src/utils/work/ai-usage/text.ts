/** The AI usage in the terminal: what stands still first, then the sums, then the log. */
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { formatDuration, formatTokens } from "@genesiscz/utils/format";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import { usd } from "./money";
import { emptySum } from "./runs";
import type { AiRun, AiSum, AiUsageResult } from "./shapes";

const minute = (at: string) => formatLocalDateTimeStamp(at, { seconds: false });

const tokensOf = ({ tokens }: AiSum) => tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;

function sumText(sum: AiSum): string {
    return [
        `${formatTokens(tokensOf(sum))} tokens`,
        `${usd(sum.listUsd)} at list price`,
        `${usd(sum.paidUsd)} paid`,
        ...(sum.timed === 0 ? [] : [formatDuration(sum.ms)]),
        ...(sum.failed === 0 ? [] : [`${sum.failed} failed`]),
        ...(sum.unpriced === 0 ? [] : [`${sum.unpriced} with no known price`]),
    ].join(", ");
}

function addTo(into: AiSum, sum: AiSum): void {
    into.calls += sum.calls;
    into.failed += sum.failed;
    into.tokens.input += sum.tokens.input;
    into.tokens.output += sum.tokens.output;
    into.tokens.cacheRead += sum.tokens.cacheRead;
    into.tokens.cacheWrite += sum.tokens.cacheWrite;
    into.listUsd += sum.listUsd;
    into.paidUsd += sum.paidUsd;
    into.unpriced += sum.unpriced;
    into.ms += sum.ms;
    into.timed += sum.timed;
}

function groupText(title: string, groups: readonly { name: string; sum: AiSum }[]): string[] {
    const sorted = groups.toSorted((a, b) => tokensOf(b.sum) - tokensOf(a.sum));
    return [title, ...sorted.map(({ name, sum }) => `  ${escapeTerminalControls(name)}: ${sumText(sum)}`)];
}

export function aiUsageText({
    window,
    pauses,
    held,
    sources,
    accounts,
    cells,
    runs,
    matching,
    next,
    notes,
    only = {},
}: AiUsageResult): string[] {
    const total = emptySum();
    const bySource = new Map(sources.map(({ id, title }) => [id, { name: title, sum: emptySum() }]));
    const byAccount = new Map(accounts.map(({ id, name }) => [id, { name, sum: emptySum() }]));

    const kinds = new Map(sources.map(({ id, kind }) => [id, kind]));
    const counted = cells.filter(
        (cell) =>
            (only.kind === undefined || kinds.get(cell.source) === only.kind) &&
            (only.source === undefined || cell.source === only.source) &&
            (only.account === undefined || cell.account === only.account) &&
            (only.model === undefined || cell.model === only.model)
    );

    for (const cell of counted) {
        for (const sum of [total, bySource.get(cell.source)?.sum, byAccount.get(cell.account)?.sum]) {
            if (sum !== undefined) {
                addTo(sum, cell);
            }
        }
    }

    const titles = new Map(sources.map(({ id, title }) => [id, title]));
    const names = new Map(accounts.map(({ id, name }) => [id, name]));
    return [
        ...pauses.flatMap(({ label, since, why, fix, lastRead }) => [
            `${label} stands still since ${minute(since)}: ${escapeTerminalControls(why)}`,
            `  ${fix.sentence} ${fix.command}${lastRead === null ? "" : `  (last read ${minute(lastRead)})`}`,
        ]),
        ...held.map(
            ({ label, until }) =>
                `${label} is being read now. If that read was killed, its lock ends at ${minute(until)}.`
        ),
        `${window.label}: ${sumText(total)}`,
        ...groupText(
            "By source",
            [...bySource.values()].filter(({ sum }) => sum.calls > 0)
        ),
        ...groupText(
            "By account",
            [...byAccount.values()].filter(({ sum }) => sum.calls > 0)
        ),
        `Log: ${runs.length} of ${matching} ${matching === 1 ? "row" : "rows"}`,
        ...runs.flatMap((run) => runText(run, titles, names)),
        ...(next === null ? [] : [`More: --before '${next}'`]),
        ...notes.map((note) => `Note: ${note}`),
        ...(only.outcome === undefined ? [] : ["Note: The sums count the runs of every outcome."]),
    ];
}

function runText(run: AiRun, titles: ReadonlyMap<string, string>, names: ReadonlyMap<string, string>): string[] {
    const who = [run.accounts.map((id) => names.get(id) ?? id).join(", "), run.models.join(", ")].filter(
        (part) => part !== ""
    );
    return [
        `  ${minute(run.at)}  ${titles.get(run.source) ?? run.source}  ${run.outcome}  ${escapeTerminalControls(run.about)}`,
        ...(run.calls === 0 ? [] : [`    ${escapeTerminalControls(who.join(", "))}: ${sumText(run)}`]),
        ...(run.startedBy === null ? [] : [`    started by: ${escapeTerminalControls(run.startedBy)}`]),
        ...(run.reads === null ? [] : [`    it read: ${escapeTerminalControls(run.reads)}`]),
        ...(run.why === null ? [] : [`    why: ${escapeTerminalControls(run.why)}`]),
        ...run.items.map(
            ({ id, title, unaccepted }) =>
                `    ${id}  ${unaccepted ? "> (found, not accepted) " : ""}${escapeTerminalControls(title)}`
        ),
        ...(run.itemCount > run.items.length ? [`    and ${run.itemCount - run.items.length} more`] : []),
    ];
}
