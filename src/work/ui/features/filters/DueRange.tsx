import { DateField } from "@app/work/ui/components/pickers";
import { DUE_PRESETS, dayDate, dayString, dueLabel, dueRange } from "@app/work/ui/features/filters/filters";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { Button } from "@ui/arc/button/button";
import { Calendar } from "@ui/arc/calendar/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/arc/popover/popover";
import { CalendarRange } from "lucide-react";
import { useState } from "react";

interface DueRangeProps {
    search: WorkSearch;
    onSearchChange: (patch: Partial<WorkSearch>) => void;
}

/**
 * The due filter in one place (W2-41 to W2-43): the common ranges as buttons, one calendar where the first click is
 * the first day and the second click the last, and a field that takes words ("Dec 18 to Dec 22"). The popover closes
 * once a range is whole, so it never stays behind while the bar moves.
 */
export function DueRange({ search, onSearchChange }: DueRangeProps) {
    const [open, setOpen] = useState(false);
    /** The first day of a range being picked; the next click ends it. */
    const [first, setFirst] = useState<string | undefined>();
    const set = search.dueFrom !== undefined || search.dueTo !== undefined;
    const shown = first ?? search.dueTo ?? search.dueFrom;

    const finish = (patch: Pick<WorkSearch, "dueFrom" | "dueTo">) => {
        onSearchChange(patch);
        setFirst(undefined);
        setOpen(false);
    };

    const pick = (date: Date) => {
        const day = dayString(date);

        if (first === undefined) {
            setFirst(day);
            return;
        }

        finish(day < first ? { dueFrom: day, dueTo: first } : { dueFrom: first, dueTo: day });
    };

    const range =
        search.dueFrom !== undefined && search.dueTo !== undefined ? `${search.dueFrom}/${search.dueTo}` : undefined;

    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                setFirst(undefined);
            }}
        >
            <PopoverTrigger asChild>
                <Button variant="ghost" size="sm" data-e2e="work-due-range" aria-pressed={set}>
                    <CalendarRange className="size-3.5" aria-hidden="true" />
                    {set ? `Due ${dueLabel(search.dueFrom, search.dueTo)}` : "Due"}
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="flex w-80 flex-col gap-3">
                <div className="flex flex-wrap gap-1">
                    {DUE_PRESETS.map((preset) => (
                        <Button
                            key={preset.id}
                            variant="ghost"
                            size="sm"
                            onClick={() => finish(dueRange(preset.id, new Date()))}
                        >
                            {preset.label}
                        </Button>
                    ))}
                </div>
                <p className="text-muted-foreground text-xs" aria-live="polite">
                    {first === undefined
                        ? "Click the first day, then the last day."
                        : `From ${dueLabel(first, first)}: now click the last day.`}
                </p>
                <Calendar
                    value={shown === undefined ? undefined : dayDate(shown)}
                    onChange={pick}
                    weekStartsOn={1}
                    locale="en-GB"
                    showToday
                />
                <DateField
                    range
                    value={range}
                    onChange={(value) => {
                        if (value === null) {
                            finish({ dueFrom: undefined, dueTo: undefined });
                            return;
                        }

                        const [from, to] = value.split("/");
                        finish({ dueFrom: from, dueTo: to ?? from });
                    }}
                />
                {set && (
                    <Button variant="ghost" size="sm" onClick={() => finish({ dueFrom: undefined, dueTo: undefined })}>
                        Any due day
                    </Button>
                )}
            </PopoverContent>
        </Popover>
    );
}
