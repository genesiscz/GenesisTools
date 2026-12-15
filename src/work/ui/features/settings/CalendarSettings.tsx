/**
 * The calendar's settings (round 4). The Settings page mounts this in its own group, so the rows live here.
 */

import { Choice, Setting } from "@app/work/ui/features/settings/parts";
import { CALENDAR_DAY_KINDS, CALENDAR_LIST_SORTS, DAY_KIND_LABEL, LIST_SORT_LABEL } from "@app/work/ui/lib/calendar";
import { useWorkSettings } from "@app/work/ui/lib/settings";

export function CalendarSettings() {
    const { settings, updateSettings } = useWorkSettings();
    const calendar = settings.calendar;

    return (
        <>
            <Setting
                name="calendar.showBy"
                label="Calendar shows items by"
                detail="The day each item sits on when the address does not say. A drag moves an item only on the day it is due or the day it starts; the day it was created, last changed or closed is a fact."
            >
                <Choice
                    label="Calendar shows items by"
                    list={CALENDAR_DAY_KINDS}
                    labels={DAY_KIND_LABEL}
                    value={calendar.showBy}
                    onChange={(showBy) => updateSettings({ calendar: { ...calendar, showBy } })}
                />
            </Setting>
            <ListSortRow />
        </>
    );
}

function ListSortRow() {
    const { settings, updateSettings } = useWorkSettings();
    const calendar = settings.calendar;

    return (
        <Setting
            name="calendar.listSort"
            label="Order of the list beside the calendar"
            detail="The items without a due or start day: the last changed first, or the oldest first. The menu over the list changes it for one visit."
        >
            <Choice
                label="Order of the list beside the calendar"
                list={CALENDAR_LIST_SORTS}
                labels={LIST_SORT_LABEL}
                value={calendar.listSort}
                onChange={(listSort) => updateSettings({ calendar: { ...calendar, listSort } })}
            />
        </Setting>
    );
}
