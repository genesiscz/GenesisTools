import { dayDate, dayString } from "@app/work/ui/features/filters/filters";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { Button } from "@ui/arc/button/button";
import { DatePicker } from "@ui/arc/date-picker/date-picker";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/arc/popover/popover";
import { CalendarRange } from "lucide-react";

interface DueRangeProps {
    search: WorkSearch;
    onSearchChange: (patch: Partial<WorkSearch>) => void;
}

/** A due range of any two days; the add menu holds the common ones. */
export function DueRange({ search, onSearchChange }: DueRangeProps) {
    const from = search.dueFrom === undefined ? undefined : dayDate(search.dueFrom);
    const to = search.dueTo === undefined ? undefined : dayDate(search.dueTo);

    return (
        <Popover>
            <PopoverTrigger asChild>
                {/* Icon only: the bar is narrow, and the add menu names the common ranges in words. */}
                <Button variant="ghost" size="sm" aria-label="Due range" title="Due range" data-e2e="work-due-range">
                    <CalendarRange className="size-3.5" aria-hidden="true" />
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="flex flex-col gap-3">
                <DatePicker
                    label="Due from"
                    value={from}
                    maxDate={to}
                    showToday
                    onChange={(date) => onSearchChange({ dueFrom: date === undefined ? undefined : dayString(date) })}
                />
                <DatePicker
                    label="Due until"
                    value={to}
                    minDate={from}
                    showToday
                    onChange={(date) => onSearchChange({ dueTo: date === undefined ? undefined : dayString(date) })}
                />
            </PopoverContent>
        </Popover>
    );
}
