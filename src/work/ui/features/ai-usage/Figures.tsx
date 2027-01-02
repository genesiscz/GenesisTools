/** The figures of the range, as the filters leave them. */
import { formatNumber } from "@genesiscz/utils/format";
import { usd } from "@genesiscz/utils/work/ai-usage/money";
import type { ReactNode } from "react";
import { type AiTotals, allTokens, timeWords } from "./ai-usage-model";

function Figure({ label, value, children }: { label: string; value: string; children?: ReactNode }) {
    return (
        <div className="min-w-0 rounded-md border border-[var(--work-hairline)] px-3 py-2" data-ai-figure={label}>
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="m-0 text-lg font-medium tabular-nums">{value}</dd>
            {children !== undefined && <dd className="m-0 text-xs leading-4 text-muted-foreground">{children}</dd>}
        </div>
    );
}

export function Figures({ total }: { total: AiTotals }) {
    const { tokens } = total;

    return (
        <dl className="m-0 grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
            <Figure label="Runs" value={total.runs.toLocaleString("en-US")}>
                {total.calls.toLocaleString("en-US")} calls
            </Figure>
            <Figure label="Tokens" value={formatNumber(allTokens(tokens))}>
                {formatNumber(tokens.input)} in, {formatNumber(tokens.output)} out, {formatNumber(tokens.cacheRead)}{" "}
                cache read, {formatNumber(tokens.cacheWrite)} cache written
            </Figure>
            <Figure label="At list price" value={usd(total.listUsd)}>
                Covered by subscriptions, not charged
                {total.unpriced > 0 && `. ${total.unpriced} calls have no known price`}
            </Figure>
            <Figure label="Paid" value={usd(total.paidUsd)}>
                {total.paidUsd > 0
                    ? "Charged by accounts that bill each call"
                    : total.unpriced > 0
                      ? "No account billed a call with a known price"
                      : "No account billed a call"}
            </Figure>
            <Figure label="Time" value={total.timed === 0 ? "Not known" : timeWords(total.ms, total.timed)}>
                {total.timed === 0
                    ? "No call says how long it took"
                    : total.timed < total.calls
                      ? `From ${total.timed} of ${total.calls} calls`
                      : undefined}
            </Figure>
            <Figure label="Failed calls" value={total.failed.toLocaleString("en-US")} />
        </dl>
    );
}
