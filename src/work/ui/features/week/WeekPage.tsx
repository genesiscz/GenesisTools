/**
 * Plan your week (`/week`): a column for each work day with its free hours, what stands in it already and what the plan
 * proposes. A row moves to another day by drag or by its menu, "Accept all" or "Accept" writes the start and due days
 * with one Undo, and "Leave out" keeps a row as it is. Nothing is written before an accept.
 */
import { InlineError, ReadError } from "@app/work/ui/components/Failure";
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { LoadingRows } from "@app/work/ui/components/notes";
import { useOpenItem, WithDetail } from "@app/work/ui/features/views/parts";
import {
    daysFor,
    dayTitle,
    dayToShow,
    LEFT_OUT,
    type Moves,
    type PlacedRow,
    placedRows,
    reasonWords,
    roomOf,
    shiftWeek,
    showDay,
} from "@app/work/ui/features/week/week-model";
import { type AcceptRow, acceptWeek } from "@app/work/ui/features/week/week-writes";
import { workQuery } from "@app/work/ui/lib/hooks";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@genesiscz/utils/ui/components/dropdown-menu";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { WeekResult } from "@genesiscz/utils/work/week/shapes";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import { Button } from "@ui/vitrinka/atoms/button";
import { ChevronLeft, ChevronRight, MoreHorizontal } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

const DRAG_TYPE = "application/x-work-week";

export interface WeekSearch {
    from?: string;
    /** The item that is open beside or over the page. */
    item?: string;
    /** Plan without reading the calendar. */
    nocal?: boolean;
}

/** Rows of "Not planned" before a click shows the rest: a full list can have hundreds. */
const LEFT_SHOWN = 8;

export function WeekPage({ search, onSearch }: { search: WeekSearch; onSearch: (next: WeekSearch) => void }) {
    const setItem = (item: string | undefined) => onSearch({ ...search, item });
    const open = useOpenItem(setItem);
    const read = useQuery({
        ...workQuery("week", {
            ...(search.from === undefined ? {} : { from: search.from }),
            ...(search.nocal === true ? { withoutCalendar: true } : {}),
        }),
        placeholderData: keepPreviousData,
    });

    if (read.data === undefined) {
        return read.isError ? (
            <ReadError what="The week" read={read} className="p-[var(--work-pad-x)]" />
        ) : (
            <LoadingRows />
        );
    }

    return (
        <div className="work-page">
            <WithDetail item={search.item} onClose={() => setItem(undefined)} onOpenItem={open}>
                <div className="work-scroll flex min-w-0 flex-col gap-3 px-[var(--work-pad-x)] py-3">
                    {read.isError && <ReadError what="The week" read={read} className="px-0" />}
                    {/* A new week starts with no moves. */}
                    <WeekBoard
                        key={read.data.monday}
                        week={read.data}
                        search={search}
                        onSearch={onSearch}
                        onOpen={open}
                    />
                </div>
            </WithDetail>
        </div>
    );
}

function WeekBoard({
    week,
    search,
    onSearch,
    onOpen,
}: {
    week: WeekResult;
    search: WeekSearch;
    onSearch: (next: WeekSearch) => void;
    onOpen: (ref: string) => void;
}) {
    const client = useQueryClient();
    const [moves, setMoves] = useState<Moves>({});
    const [allLeft, setAllLeft] = useState(false);
    const rows = placedRows(week, moves);
    const accept = useMutation({ mutationFn: (items: AcceptRow[]) => acceptWeek(client, items) });
    const days = useRef<HTMLDivElement>(null);
    // Read once for each week (the board has the Monday as its key), so a new read does not move a scrolled row.
    const [first] = useState(() => dayToShow(week));
    useLayoutEffect(() => {
        const row = days.current;

        if (row !== null && first !== undefined && row.scrollWidth > row.clientWidth) {
            showDay(row, first);
        }
    }, [first]);
    const take = (chosen: readonly PlacedRow[]) => {
        if (!accept.isPending && chosen.length > 0) {
            accept.mutate(chosen.map(({ proposal, start, due }) => ({ ref: proposal.ref, start, due })));
        }
    };
    const move = (ref: string, to: string) => setMoves((current) => ({ ...current, [ref]: to }));
    const out = week.proposals.filter(({ ref }) => moves[ref] === LEFT_OUT);
    const calendar = week.calendar;

    return (
        <>
            <header className="flex flex-wrap items-center gap-3 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
                <h1 className="text-base font-medium">Plan your week</h1>
                <span className="flex items-center gap-1">
                    <Button
                        variant="ghost"
                        size="sm"
                        aria-label="The week before"
                        onClick={() => onSearch({ ...search, from: shiftWeek(week.monday, -1) })}
                    >
                        <ChevronLeft aria-hidden="true" className="size-4" />
                    </Button>
                    <span className="text-sm tabular-nums">Week of {dayTitle(week.monday)}</span>
                    <Button
                        variant="ghost"
                        size="sm"
                        aria-label="The week after"
                        onClick={() => onSearch({ ...search, from: shiftWeek(week.monday, 1) })}
                    >
                        <ChevronRight aria-hidden="true" className="size-4" />
                    </Button>
                </span>
                <span className="flex items-center gap-1.5 text-sm">
                    <Checkbox
                        label="Plan without the calendar"
                        checked={search.nocal === true}
                        onCheckedChange={(checked) =>
                            onSearch({ ...search, nocal: checked === true ? true : undefined })
                        }
                    />
                </span>
                <Link to="/settings" hash="settings-week" className="work-link text-xs">
                    Working hours
                </Link>
                <Button
                    variant="primary"
                    size="sm"
                    className="ml-auto"
                    disabled={rows.length === 0}
                    title={rows.length === 0 ? "There is nothing to accept" : undefined}
                    aria-busy={accept.isPending}
                    onClick={() => take(rows)}
                    data-week-accept-all=""
                >
                    Accept all ({rows.length})
                </Button>
            </header>
            <InlineError error={accept.error} typed={false} />
            {calendar.state === "blocked" && (
                <div role="alert" className="flex flex-col items-start gap-1 rounded-md border p-3 text-sm">
                    <p>The calendar cannot be read, so nothing is proposed. {calendar.reason}</p>
                    {calendar.fix !== null && <p className="work-ref [overflow-wrap:anywhere]">{calendar.fix}</p>}
                    <Button variant="ghost" size="sm" onClick={() => onSearch({ ...search, nocal: true })}>
                        Plan without the calendar
                    </Button>
                </div>
            )}
            {calendar.state === "without" && (
                <p className="px-[var(--work-pad-x)] text-xs text-muted-foreground">
                    Planned without the calendar: meetings are not counted.
                </p>
            )}
            {/* Items that did not fit are listed below with the reason, so "nothing new" would be wrong then. */}
            {week.proposals.length === 0 && week.left.length === 0 && calendar.state !== "blocked" && (
                <p className="px-[var(--work-pad-x)] text-sm text-muted-foreground" data-week-empty="">
                    Nothing new to plan this week. Only open items of yours with a severity or a due day are planned.{" "}
                    <Link to="/all" className="work-link">
                        Open every project
                    </Link>
                </p>
            )}
            <div
                ref={days}
                className="grid min-w-0 auto-cols-[minmax(12rem,1fr)] grid-flow-col gap-2 overflow-x-auto pb-1"
            >
                {week.days.map((day) => (
                    <DayColumn
                        key={day.day}
                        day={day}
                        week={week}
                        rows={rows}
                        onMove={move}
                        onTake={(row) => take([row])}
                        busy={accept.isPending}
                        onOpen={onOpen}
                    />
                ))}
            </div>
            {out.length > 0 && (
                <section aria-label="Left out" className="px-[var(--work-pad-x)] pt-2 text-sm">
                    <h2 className="pb-1 text-sm font-medium">Left out by you</h2>
                    <ul className="flex flex-col gap-1">
                        {out.map((proposal) => (
                            <li key={proposal.ref} className="flex flex-wrap items-center gap-2">
                                <ItemLink
                                    itemRef={proposal.ref}
                                    onOpen={onOpen}
                                    className="min-w-0 truncate rounded-sm hover:underline"
                                >
                                    {proposal.title}
                                </ItemLink>
                                <Button variant="ghost" size="sm" onClick={() => move(proposal.ref, proposal.start)}>
                                    Put back
                                </Button>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
            {week.left.length > 0 && (
                <section aria-label="Not planned" className="px-[var(--work-pad-x)] pt-2 text-sm">
                    <h2 className="pb-1 text-sm font-medium">Not planned ({week.left.length})</h2>
                    <ul className="flex flex-col gap-1">
                        {(allLeft ? week.left : week.left.slice(0, LEFT_SHOWN)).map((row) => (
                            <li key={row.ref} className="flex flex-wrap items-center gap-2">
                                <ItemLink
                                    itemRef={row.ref}
                                    onOpen={onOpen}
                                    className="min-w-0 truncate rounded-sm hover:underline"
                                >
                                    {row.title}
                                </ItemLink>
                                <span className="text-xs text-muted-foreground">{reasonWords(row.why)}</span>
                            </li>
                        ))}
                    </ul>
                    {week.left.length > LEFT_SHOWN && (
                        <Button
                            variant="ghost"
                            size="sm"
                            aria-expanded={allLeft}
                            onClick={() => setAllLeft((shown) => !shown)}
                        >
                            {allLeft ? "Show fewer" : `Show all ${week.left.length}`}
                        </Button>
                    )}
                </section>
            )}
            {week.unranked > 0 && (
                <p className="px-[var(--work-pad-x)] text-xs text-muted-foreground">
                    {week.unranked} open {week.unranked === 1 ? "item has" : "items have"} no severity and no due day,
                    so the plan leaves {week.unranked === 1 ? "it" : "them"} alone.
                </p>
            )}
        </>
    );
}

function DayColumn({
    day,
    week,
    rows,
    onMove,
    onTake,
    busy,
    onOpen,
}: {
    day: WeekResult["days"][number];
    week: WeekResult;
    rows: readonly PlacedRow[];
    onMove: (ref: string, to: string) => void;
    onTake: (row: PlacedRow) => void;
    busy: boolean;
    onOpen: (ref: string) => void;
}) {
    const [over, setOver] = useState(false);
    const here = rows.filter((row) => row.start === day.day);
    const held = week.standing.filter((row) => row.day === day.day);
    // A long item has its card on its first day, and each later day says what of it goes on there.
    const goesOn = rows.flatMap(({ proposal, parts }) =>
        parts
            .slice(1)
            .filter((part) => part.day === day.day)
            .map((part) => ({ ref: proposal.ref, title: proposal.title, hours: part.hours }))
    );
    const room = roomOf(day, rows);
    const meetings =
        day.meetings === null
            ? null
            : `${day.meetings.count === 1 ? "1 meeting" : `${day.meetings.count} meetings`}, ${day.meetings.hours} h`;

    return (
        <section
            aria-label={dayTitle(day.day)}
            data-week-day={day.day}
            className={cn(
                "flex min-h-[14rem] min-w-0 flex-col gap-2 rounded-md border border-[var(--work-hairline)] p-2",
                // The head keeps its full colour: dimmed with the rest it was too faint to read.
                day.past && "[&>:not(header)]:opacity-60",
                over && "outline outline-2 -outline-offset-2 outline-[var(--primary)]"
            )}
            onDragOver={(event) => {
                if (!day.past && event.dataTransfer.types.includes(DRAG_TYPE)) {
                    event.preventDefault();
                    setOver(true);
                }
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(event) => {
                setOver(false);
                const ref = event.dataTransfer.getData(DRAG_TYPE);
                const row = rows.find(({ proposal }) => proposal.ref === ref);

                // A due day that is still to come is never passed.
                if (row !== undefined && daysFor(row.proposal, week).includes(day.day)) {
                    event.preventDefault();
                    onMove(ref, day.day);
                }
            }}
        >
            <header className="flex flex-col">
                <h2 className={cn("text-sm font-medium", day.day === week.today && "text-[var(--primary)]")}>
                    {dayTitle(day.day)}
                </h2>
                <p className="text-xs text-muted-foreground tabular-nums">
                    {/* With a calendar that cannot be read, nobody knows how many hours are free. */}
                    {day.past ? "Past" : day.free === null ? "Free hours not known" : `${day.free} h free`}
                    {week.calendar.state === "read" && meetings !== null && ` · ${meetings}`}
                </p>
                {!day.past && room !== null && (
                    <p
                        className={cn(
                            "text-xs tabular-nums",
                            room < 0 ? "text-[var(--work-tone-danger)]" : "text-muted-foreground"
                        )}
                    >
                        {room < 0
                            ? `${-room} h more than is free`
                            : room === 0
                              ? "Fully planned"
                              : `${room} h still to plan`}
                    </p>
                )}
            </header>
            {held.map((row) => (
                <ItemLink
                    key={row.ref}
                    itemRef={row.ref}
                    onOpen={onOpen}
                    className="truncate rounded border border-dashed border-[var(--work-hairline)] px-1.5 py-0.5 text-xs text-muted-foreground"
                    title={`${row.title} · ${row.hours === 0 ? "goes on from an earlier week" : `stands here already, ${row.hours} h`}`}
                >
                    {row.title}
                </ItemLink>
            ))}
            {goesOn.map((row) => (
                <ItemLink
                    key={row.ref}
                    itemRef={row.ref}
                    onOpen={onOpen}
                    className="truncate rounded border border-[var(--work-hairline)] px-1.5 py-0.5 text-xs text-muted-foreground"
                    title={`${row.title} · goes on here, ${row.hours} h`}
                >
                    {row.hours} h of {row.title}
                </ItemLink>
            ))}
            {here.map((row) => (
                <ProposalCard
                    key={row.proposal.ref}
                    row={row}
                    week={week}
                    onMove={onMove}
                    onTake={onTake}
                    busy={busy}
                    onOpen={onOpen}
                />
            ))}
        </section>
    );
}

function ProposalCard({
    row,
    week,
    onMove,
    onTake,
    busy,
    onOpen,
}: {
    row: PlacedRow;
    week: WeekResult;
    onMove: (ref: string, to: string) => void;
    onTake: (row: PlacedRow) => void;
    busy: boolean;
    onOpen: (ref: string) => void;
}) {
    const { proposal } = row;
    const targets = daysFor(proposal, week).filter((day) => day !== row.start);
    const more = row.parts.slice(1).map((part) => dayTitle(part.day));

    return (
        <article
            draggable
            data-week-row={proposal.ref}
            className="flex min-w-0 cursor-grab flex-col gap-1 rounded-md border border-[var(--work-hairline)] bg-background p-2 text-sm"
            onDragStart={(event) => {
                event.dataTransfer.setData(DRAG_TYPE, proposal.ref);
                event.dataTransfer.effectAllowed = "move";
            }}
        >
            <ItemLink
                itemRef={proposal.ref}
                onOpen={onOpen}
                className="rounded-sm font-medium [overflow-wrap:anywhere] hover:underline"
                title={proposal.title}
            >
                {proposal.title}
            </ItemLink>
            <p className="text-xs text-muted-foreground">
                {proposal.project} · {proposal.hours} h{more.length > 0 ? `, goes on ${more.join(", ")}` : ""}
                {row.moved ? " · moved by you" : ""}
            </p>
            <p className="text-xs text-muted-foreground">{reasonWords(proposal.why)}</p>
            <div className="flex items-center gap-1">
                <Button size="sm" disabled={busy} onClick={() => onTake(row)} data-week-accept="">
                    Accept
                </Button>
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <Button
                            variant="ghost"
                            size="sm"
                            aria-label={`Move ${proposal.title}`}
                            title="Move or leave out"
                        >
                            <MoreHorizontal aria-hidden="true" className="size-4" />
                        </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start">
                        {targets.map((day) => (
                            <DropdownMenuItem key={day} onSelect={() => onMove(proposal.ref, day)}>
                                Move to {dayTitle(day)}
                            </DropdownMenuItem>
                        ))}
                        {targets.length > 0 && <DropdownMenuSeparator />}
                        <DropdownMenuItem onSelect={() => onMove(proposal.ref, LEFT_OUT)}>Leave out</DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            </div>
        </article>
    );
}
