/** One row for each AI run, newest first, grouped by day. A row opens to every number it has. */
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { WorkerLink } from "@app/work/ui/features/overview/WorkerLink";
import { dayKey, formatDate } from "@app/work/ui/lib/dates";
import { formatNumber } from "@genesiscz/utils/format";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { usd } from "@genesiscz/utils/work/ai-usage/money";
import type { AiItem, AiRun, AiUsageResult } from "@genesiscz/utils/work/ai-usage/shapes";
import {
    Bot,
    Check,
    ChevronRight,
    CircleAlert,
    Clock,
    Inbox,
    LoaderCircle,
    MessageSquareText,
    Wrench,
} from "lucide-react";
import { useState } from "react";
import { OUTCOME_WORDS, timeWords } from "./ai-usage-model";

const KIND_ICONS = { integration: Inbox, agent: Bot, answer: MessageSquareText, tool: Wrench } as const;
const SHOWN_ITEMS = 3;

const OUTCOME_LOOK = {
    done: { Glyph: Check, tone: "work-tone-muted" },
    running: { Glyph: LoaderCircle, tone: "work-tone-info" },
    failed: { Glyph: CircleAlert, tone: "work-tone-danger" },
    waits: { Glyph: Clock, tone: "work-tone-warn" },
} as const;

function clockOf(iso: string): string {
    return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function dayHeading(day: string): string {
    const weekday = new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { weekday: "long" });
    return day === dayKey(new Date()) ? `Today, ${formatDate(day, "day")}` : `${weekday}, ${formatDate(day, "day")}`;
}

function exactTime(iso: string): string {
    return `${formatDate(iso, "day")}, ${new Date(iso).toLocaleTimeString("en-GB")}`;
}

function priceWords(run: Pick<AiRun, "listUsd" | "paidUsd" | "unpriced" | "calls">): string {
    const parts: string[] = [];

    if (run.listUsd > 0) {
        parts.push(`${usd(run.listUsd)} at list price`);
    }

    if (run.paidUsd > 0) {
        parts.push(`${usd(run.paidUsd)} paid`);
    }

    if (run.unpriced > 0) {
        parts.push(run.unpriced === run.calls ? "no known price" : `${run.unpriced} calls without a price`);
    }

    return parts.length === 0 ? "$0.00" : parts.join(", ");
}

function ItemChip({ item, onOpen }: { item: AiItem; onOpen: (ref: string) => void }) {
    return (
        <ItemLink
            itemRef={item.id}
            onOpen={onOpen}
            data-peek-ref={item.id}
            className="inline-flex min-w-0 max-w-full items-center sm:max-w-md gap-1 rounded px-1 hover:bg-[var(--work-wash-strong)]"
            title={`${item.title} (${item.project})`}
        >
            <StateGlyph state={item.state} />
            <span className="truncate">{item.title}</span>
            {item.unaccepted && <span className="flex-none text-muted-foreground">not accepted yet</span>}
        </ItemLink>
    );
}

export function RunLog({
    data,
    runs,
    onOpenItem,
}: {
    data: AiUsageResult;
    runs: readonly AiRun[];
    onOpenItem: (ref: string) => void;
}) {
    const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
    const accounts = new Map(data.accounts.map((account) => [account.id, account.name]));
    const sources = new Map(data.sources.map((source) => [source.id, source]));
    const days: { day: string; runs: AiRun[] }[] = [];

    for (const run of runs) {
        // The store orders the log by the last call, so the day and the time of a row are those too.
        const day = dayKey(new Date(run.endedAt));
        const last = days.at(-1);

        if (last?.day === day) {
            last.runs.push(run);
        } else {
            days.push({ day, runs: [run] });
        }
    }

    const toggle = (id: string): void =>
        setOpen((before) => {
            const next = new Set(before);

            if (!next.delete(id)) {
                next.add(id);
            }

            return next;
        });

    return (
        <div data-ai-log="">
            {days.map(({ day, runs }) => (
                <section key={day}>
                    <h3 className="m-0 border-b border-[var(--work-hairline)] py-1 text-xs font-medium text-muted-foreground">
                        {dayHeading(day)}
                    </h3>
                    <ul className="m-0 list-none p-0">
                        {runs.map((run) => {
                            const source = sources.get(run.source);
                            const SourceIcon = KIND_ICONS[source?.kind ?? "tool"];
                            const { Glyph, tone } = OUTCOME_LOOK[run.outcome];
                            const expanded = open.has(run.id);

                            return (
                                <li
                                    key={run.id}
                                    className="border-b border-[var(--work-hairline)] py-1.5 text-[0.8125rem]"
                                    data-ai-run={run.id}
                                    onKeyDown={(event) => {
                                        if (event.key === "Escape" && expanded) {
                                            event.stopPropagation();
                                            toggle(run.id);
                                        }
                                    }}
                                >
                                    <div className="flex items-start gap-2">
                                        <span
                                            className="w-11 flex-none pt-0.5 text-xs tabular-nums text-muted-foreground"
                                            title={`From ${exactTime(run.at)} to ${exactTime(run.endedAt)}`}
                                        >
                                            {clockOf(run.endedAt)}
                                        </span>
                                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                                <button
                                                    type="button"
                                                    className="flex min-w-0 flex-1 basis-60 items-start gap-1 rounded text-left hover:bg-[var(--work-wash)]"
                                                    aria-expanded={expanded}
                                                    onClick={() => toggle(run.id)}
                                                >
                                                    <ChevronRight
                                                        aria-hidden="true"
                                                        className={cn(
                                                            "mt-0.5 size-3.5 flex-none",
                                                            expanded && "rotate-90"
                                                        )}
                                                    />
                                                    <span className="min-w-0 [overflow-wrap:anywhere]">
                                                        {run.about}
                                                    </span>
                                                </button>
                                                <span
                                                    className="inline-flex flex-none items-center gap-1 text-xs text-muted-foreground"
                                                    title={source?.kind}
                                                >
                                                    <SourceIcon aria-hidden="true" className="size-3.5" />
                                                    {source?.title ?? run.source}
                                                </span>
                                                <span
                                                    className={cn(
                                                        "inline-flex flex-none items-center gap-1 text-xs",
                                                        tone
                                                    )}
                                                >
                                                    <Glyph aria-hidden="true" className="size-3.5" />
                                                    {OUTCOME_WORDS[run.outcome]}
                                                </span>
                                            </div>
                                            {run.why !== null &&
                                                (run.outcome === "failed" || run.outcome === "waits") && (
                                                    <p
                                                        className={cn(
                                                            "m-0 ps-[1.125rem] text-xs [overflow-wrap:anywhere]",
                                                            tone
                                                        )}
                                                    >
                                                        {run.why}
                                                    </p>
                                                )}
                                            {/* A row that only says why an integration stood still called no model. */}
                                            {run.calls > 0 && (
                                                <p className="m-0 flex flex-wrap gap-x-3 ps-[1.125rem] text-xs text-muted-foreground">
                                                    <span>
                                                        {run.accounts.map((id) => accounts.get(id) ?? id).join(", ")}
                                                    </span>
                                                    <span>{run.models.join(", ")}</span>
                                                    <span className="tabular-nums" title="Tokens in / out / cache">
                                                        {formatNumber(run.tokens.input)} in /{" "}
                                                        {formatNumber(run.tokens.output)} out /{" "}
                                                        {formatNumber(run.tokens.cacheRead + run.tokens.cacheWrite)}{" "}
                                                        cache
                                                    </span>
                                                    <span className="tabular-nums">{priceWords(run)}</span>
                                                    {run.timed > 0 && (
                                                        <span className="tabular-nums" title="How long">
                                                            {timeWords(run.ms, run.timed)}
                                                        </span>
                                                    )}
                                                </p>
                                            )}
                                            {run.items.length > 0 && (
                                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 ps-3.5 text-xs">
                                                    {run.items
                                                        .slice(0, expanded ? run.items.length : SHOWN_ITEMS)
                                                        .map((item) => (
                                                            <ItemChip key={item.id} item={item} onOpen={onOpenItem} />
                                                        ))}
                                                    {!expanded && run.itemCount > SHOWN_ITEMS && (
                                                        <button
                                                            type="button"
                                                            className="work-link py-0 text-xs"
                                                            aria-label={`Show ${run.itemCount - SHOWN_ITEMS} more items`}
                                                            onClick={() => toggle(run.id)}
                                                        >
                                                            +{run.itemCount - SHOWN_ITEMS}
                                                        </button>
                                                    )}
                                                    {expanded && run.itemCount > run.items.length && (
                                                        <span className="text-muted-foreground">
                                                            and {run.itemCount - run.items.length} more not listed here
                                                        </span>
                                                    )}
                                                </div>
                                            )}
                                            {expanded && <RunDetails run={run} />}
                                        </div>
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                </section>
            ))}
        </div>
    );
}

function RunDetails({ run }: { run: AiRun }) {
    const exact = (value: number): string => value.toLocaleString("en-US");
    const facts: [string, string][] = [
        ...(run.startedBy === null ? [] : [["Started by", run.startedBy] satisfies [string, string]]),
        ...(run.reads === null ? [] : [["It read", run.reads] satisfies [string, string]]),
    ];
    const calls: [string, string][] = [
        ["Calls", run.failed === 0 ? exact(run.calls) : `${exact(run.calls)}, ${exact(run.failed)} failed`],
        ["Tokens in", exact(run.tokens.input)],
        ["Tokens out", exact(run.tokens.output)],
        ["Cache read", exact(run.tokens.cacheRead)],
        ["Cache written", exact(run.tokens.cacheWrite)],
        ["At list price", usd(run.listUsd)],
        ["Paid", usd(run.paidUsd)],
        ["First call", exactTime(run.at)],
        ["Last call", exactTime(run.endedAt)],
        [
            "Time",
            run.timed === 0
                ? "time not known"
                : run.timed < run.calls
                  ? `${timeWords(run.ms, run.timed)}, from ${run.timed} of ${run.calls} calls`
                  : timeWords(run.ms, run.timed),
        ],
    ];
    // A time in which an integration stood still has a start and an end, and no call to count.
    const still: [string, string][] = [
        ["Since", exactTime(run.at)],
        ["Last look", exactTime(run.endedAt)],
    ];
    const session = run.session;

    return (
        <dl className="m-0 mt-1 grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-x-4 gap-y-1 rounded-md bg-[var(--work-wash)] p-2 text-xs">
            {[...facts, ...(run.calls === 0 ? still : calls)].map(([label, value]) => (
                <div key={label} className="min-w-0">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="m-0 tabular-nums">{value}</dd>
                </div>
            ))}
            {session !== null && (
                <div className="min-w-0">
                    <dt className="text-muted-foreground">Session</dt>
                    <dd className="m-0 flex min-w-0">
                        <WorkerLink worker={session.id} title="What this session holds, on the Workers page">
                            {session.title ?? session.id.slice(0, 8)}
                        </WorkerLink>
                    </dd>
                </div>
            )}
        </dl>
    );
}
