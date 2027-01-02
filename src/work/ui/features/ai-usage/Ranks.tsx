/** Who used it: by account, by model and by source. A click filters on a row, a second click clears that. */
import { useState } from "react";
import {
    type AiMeasure,
    type AiRankRow,
    type AiSplit,
    formatMeasure,
    MEASURE_WORDS,
    SPLIT_WORDS,
} from "./ai-usage-model";
import { seriesColor } from "./series";

const SHOWN = 6;

export function RankList({
    split,
    rows,
    measure,
    picked,
    slots,
    nameOf,
    onPick,
}: {
    split: AiSplit;
    rows: readonly AiRankRow[];
    measure: AiMeasure;
    picked: string | undefined;
    slots: ReadonlyMap<string, number>;
    nameOf: (id: string) => string;
    onPick: (id: string | undefined) => void;
}) {
    const [all, setAll] = useState(false);
    const largest = Math.max(0, ...rows.map((row) => row.value ?? 0));
    const shown = all ? rows : rows.slice(0, SHOWN);

    return (
        <section className="min-w-0 rounded-md border border-[var(--work-hairline)] p-3" data-ai-rank={split}>
            <h2 className="m-0 pb-1 text-sm font-medium">By {SPLIT_WORDS[split].toLowerCase()}</h2>
            <p className="m-0 pb-1 text-xs text-muted-foreground">{MEASURE_WORDS[measure]}</p>
            {rows.length === 0 && <p className="m-0 text-xs text-muted-foreground">Nothing here.</p>}
            <ul className="m-0 list-none p-0">
                {shown.map((row) => (
                    <li key={row.id}>
                        <button
                            type="button"
                            className="flex w-full flex-col gap-1 rounded px-1.5 py-1 text-left text-[0.8125rem] hover:bg-[var(--work-wash)] aria-pressed:bg-[var(--work-wash-strong)]"
                            aria-pressed={picked === row.id}
                            title={picked === row.id ? "Clear this filter" : `Show only ${nameOf(row.id)}`}
                            onClick={() => onPick(picked === row.id ? undefined : row.id)}
                        >
                            <span className="flex w-full items-baseline gap-3">
                                <span className="min-w-0 flex-1 truncate">{nameOf(row.id)}</span>
                                <span className="flex-none tabular-nums">{formatMeasure(row.value, measure)}</span>
                            </span>
                            <span aria-hidden="true" className="block h-1 w-full">
                                <span
                                    className="block h-full rounded-sm"
                                    style={{
                                        width: `${largest === 0 ? 0 : ((row.value ?? 0) / largest) * 100}%`,
                                        background: seriesColor(slots.get(row.id) ?? null),
                                    }}
                                />
                            </span>
                        </button>
                    </li>
                ))}
            </ul>
            {rows.length > SHOWN && (
                <button type="button" className="work-link text-xs" aria-expanded={all} onClick={() => setAll(!all)}>
                    {all ? "Show fewer" : `Show all ${rows.length}`}
                </button>
            )}
        </section>
    );
}
