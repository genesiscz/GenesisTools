/**
 * One time of an item that can be late, due soon or stale (a due or start day, a snooze end, its last change, a wait,
 * how long it is in its state): its text as the settings say (relative, or a date), its tone, a glyph beside a toned
 * time so the colour is never the only cue (with the short words "3 d late", "today" where a row has room), and the
 * exact time with what the tone means in the tooltip. A past moment that cannot be late is an EventTime.
 */
import {
    readsRelative,
    type TimeKind,
    type TimeOptions,
    type TimeStatus,
    timeMark,
    timeText,
    timeTip,
    timeVerdict,
} from "@app/work/ui/lib/time-tone";
import { toneClass } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { ItemState } from "@genesiscz/utils/work/model/vocab";
import { CalendarClock, CircleAlert, Clock, Hourglass, type LucideIcon } from "lucide-react";

/** The glyph of each toned status: late is an alert, today a calendar, soon a clock, stale an hourglass. */
const CUE: Partial<Record<TimeStatus, LucideIcon>> = {
    overdue: CircleAlert,
    today: CalendarClock,
    soon: Clock,
    stale: Hourglass,
};

export interface TimeCellProps {
    /** A day (YYYY-MM-DD), a local minute or an ISO timestamp; nothing renders without one. */
    at: string | undefined;
    kind: TimeKind;
    /** The item's state: the plan of a closed item reads quiet, and only an open item goes stale. */
    state: ItemState;
    options: TimeOptions;
    /** The days each state may last before it is stale (the settings' `staleDays`), for kind "stateSince". */
    stateDays?: Partial<Record<string, number>>;
    /** "cell": a narrow list or card cell; "row": a property row with room for the day, the clock and the words. */
    room?: "cell" | "row";
    /** Injected in tests and frozen shots; the moment of the draw otherwise. */
    now?: Date;
    className?: string;
}

export function TimeCell({ at, kind, state, options, stateDays, room = "cell", now, className }: TimeCellProps) {
    if (at === undefined || at === "") {
        return null;
    }

    const moment = now ?? new Date();
    const verdict = timeVerdict({ kind, at, state, options, stateDays, now: moment });
    const Cue = verdict.tone === undefined ? undefined : CUE[verdict.status];
    // A relative text already says how far ("3 d ago"); a date gets the words beside it where the row has room.
    const mark =
        room === "row" && !readsRelative({ kind, text: options.text, room })
            ? timeMark({ at, verdict, now: moment })
            : undefined;

    return (
        <time
            dateTime={at}
            title={timeTip({ kind, at, verdict, now: moment })}
            className={cn(
                // A cell's short form is never cut (X-08): the time keeps its room and its neighbours give way. A row's
                // longer words wrap instead of ending in an ellipsis.
                room === "cell" ? "flex-none whitespace-nowrap" : "min-w-0",
                "tabular-nums",
                verdict.tone !== undefined && toneClass(verdict.tone),
                className
            )}
            data-time-status={verdict.status}
        >
            {Cue !== undefined && (
                <Cue aria-hidden="true" className="mr-1 inline size-3 align-[-0.125em]" data-time-cue="" />
            )}
            {timeText({ kind, at, text: options.text, room, now: moment })}
            {mark !== undefined && (
                <span aria-hidden="true" className="ml-1.5 text-[0.75rem]">
                    {mark}
                </span>
            )}
            {verdict.words !== undefined && <span className="sr-only"> ({verdict.words})</span>}
        </time>
    );
}
