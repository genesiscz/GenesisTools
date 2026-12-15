/**
 * A date field that reads words: "tomorrow", "fri", "next mon", "+3d", "2w", "dec 20", "20.12.", "2026-12-20", or a
 * preset. It shows the dashboard's one date format, and a preview of what the typed words mean before they are kept.
 * With `range` it takes "Dec 18 to Dec 22" and its value is "start/due" (an ISO 8601 interval of two days).
 */
import { formatDate, parseDateInput, parseDateRange, rangeOf, rangeValue } from "@app/work/ui/lib/dates";
import { useState } from "react";

export interface DateFieldProps {
    value?: string;
    onChange(v: string | null): void;
    range?: boolean;
}

interface Preset {
    label: string;
    words: string;
}

const PRESETS: Preset[] = [
    { label: "Today", words: "today" },
    { label: "Tomorrow", words: "tomorrow" },
    { label: "Next Monday", words: "next mon" },
    { label: "In 2 weeks", words: "+2w" },
    { label: "End of month", words: "eom" },
];

function shown(value: string | undefined, range: boolean): string {
    if (value === undefined || value === "") {
        return "";
    }

    const both = range ? rangeOf(value) : undefined;
    return both !== undefined
        ? `${formatDate(both.start, "day")} to ${formatDate(both.due, "day")}`
        : formatDate(value, "day");
}

/** What the typed words mean: the value to keep, null to clear, or undefined when they are not a date. */
function meaning(text: string, range: boolean): string | null | undefined {
    if (range) {
        const both = parseDateRange(text);

        if (both !== undefined) {
            return rangeValue(both);
        }
    }

    return parseDateInput(text);
}

export function DateField({ value, onChange, range = false }: DateFieldProps) {
    const [typed, setTyped] = useState<string | undefined>(undefined);
    const editing = typed !== undefined;
    const parsed = editing ? meaning(typed, range) : undefined;

    const keep = (next: string | null | undefined): void => {
        setTyped(undefined);

        if (next !== undefined && next !== (value ?? null)) {
            onChange(next);
        }
    };

    return (
        <div className="flex flex-col gap-1.5" data-e2e="work-date-field">
            <input
                value={editing ? typed : shown(value, range)}
                aria-label={range ? "Start and due" : "Date"}
                // The examples read as every other date of the app (W-18); the field takes them in any case.
                placeholder={range ? "Dec 18 to Dec 22" : "Tomorrow, Fri, +3d, Dec 20"}
                className="h-8 rounded-md border border-input bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring"
                onFocus={() => setTyped(value === undefined ? "" : rangeOf(value) ? value.replace("/", " to ") : value)}
                onChange={(event) => setTyped(event.target.value)}
                onBlur={() => keep(parsed)}
                onKeyDown={(event) => {
                    if (event.key === "Enter") {
                        event.preventDefault();
                        keep(parsed);
                    }
                }}
            />
            {editing && typed.trim() !== "" && (
                <p
                    className={
                        parsed === undefined ? "px-1 text-xs work-tone-warn" : "px-1 text-xs text-muted-foreground"
                    }
                >
                    {parsed === undefined ? "Not a date" : parsed === null ? "No date" : shown(parsed, range)}
                </p>
            )}
            {!range && (
                <div className="flex flex-wrap gap-1">
                    {PRESETS.map((preset) => (
                        <button
                            key={preset.label}
                            type="button"
                            className="work-link h-6 px-1.5 text-xs"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => keep(parseDateInput(preset.words))}
                        >
                            {preset.label}
                        </button>
                    ))}
                    <button
                        type="button"
                        className="work-link h-6 px-1.5 text-xs"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => keep(null)}
                    >
                        No date
                    </button>
                </div>
            )}
        </div>
    );
}
