/**
 * A moment something happened (a change, an open, a claim, a search, a session's last action): its text by the time
 * setting, and the exact day and clock behind it. A past moment is never late, so it has no tone; a time of an item
 * that can be late or stale (a due day, its last change) is a TimeCell.
 */
import { activityMoment, formatDate } from "@app/work/ui/lib/dates";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { timeText } from "@app/work/ui/lib/time-tone";
import { cn } from "@genesiscz/utils/ui/lib/utils";

export interface EventTimeProps {
    /** An ISO timestamp; nothing renders without one. */
    at: string | undefined;
    /** What the moment is, said before the exact time in the tooltip: "Changed", "Opened", "Active since". */
    label: string;
    /** Words on screen before the time ("since", "active"). */
    prefix?: string;
    /** "cell": a narrow cell (relative when the setting says "As fits"); "row": room for the day and the clock. */
    room?: "cell" | "row";
    /** The setting the text follows: the dashboard's "Time" (default), or "Times in the activity" for a row of a feed. */
    setting?: "time" | "activity";
    className?: string;
}

export function EventTime({ at, label, prefix, room = "cell", setting = "time", className }: EventTimeProps) {
    const { settings } = useWorkSettings();

    if (at === undefined || at === "") {
        return null;
    }

    return (
        <time
            dateTime={at}
            title={`${label} ${formatDate(at, "dayTime")}`}
            className={cn(
                // The short form of a cell is never cut (X-08); a row's day and clock wrap instead of an ellipsis.
                room === "cell" ? "flex-none whitespace-nowrap" : "min-w-0",
                "tabular-nums",
                className
            )}
        >
            {prefix !== undefined && `${prefix} `}
            {setting === "activity"
                ? activityMoment(Date.parse(at), settings.activityTime)
                : timeText({ kind: "updated", at, text: settings.time.text, room })}
        </time>
    );
}
