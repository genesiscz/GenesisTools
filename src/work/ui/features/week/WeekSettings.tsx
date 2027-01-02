/** The working hours that a week is planned into (machine.week), written through machineSet like the reminders. */
import { InlineError, ReadError } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { DAYS } from "@app/work/ui/features/settings/outside-model";
import { CONTROL_CLASS, NumberField, Setting } from "@app/work/ui/features/settings/parts";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { ChipGroup } from "@genesiscz/utils/ui/arc/chip-group/chip-group";
import type { MachineSettingPath, MachineSettingValue } from "@genesiscz/utils/work/triggers/types";
import { WEEK_LIMITS } from "@genesiscz/utils/work/week/shapes";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

/** Reads no calendar: only the settings are wanted. */
const READ = workQuery("week", { withoutCalendar: true });
const HOUR_CHOICES = [0.25, 0.5, 1, 2, 3, 4, 6, 8];

export function WeekSettings() {
    const read = useQuery(READ);
    const write = useWorkWrite("machineSet");
    // What is chosen and not read back yet, so a control never jumps to the old value.
    const pending = write.isPending ? write.variables?.params : undefined;
    const set = (path: MachineSettingPath, value: MachineSettingValue) => write.mutate({ params: { path, value } });

    if (read.isPending) {
        return <LoadingRows />;
    }

    if (read.data === undefined) {
        return <ReadError what="The working hours" read={read} className="px-[var(--work-pad-x)] py-2.5" />;
    }

    const settings = { ...read.data.settings };

    if (pending !== undefined) {
        Object.assign(settings, { [String(pending.path).replace("week.", "")]: pending.value });
    }

    return (
        <>
            <Setting
                name="week"
                label="Working hours"
                detail={`The plan of a week fills the hours from ${settings.from} to ${settings.to}, less the meetings.`}
            >
                <div className="flex items-center gap-2 text-sm">
                    <ClockField
                        label="The working day starts"
                        value={settings.from}
                        onCommit={(v) => set("week.from", v)}
                    />
                    <span className="text-muted-foreground">to</span>
                    <ClockField label="The working day ends" value={settings.to} onCommit={(v) => set("week.to", v)} />
                </div>
            </Setting>
            <Setting name="week" label="Work days" detail="The days that get a column on the week page." wide>
                <ChipGroup
                    label="Work days"
                    options={DAYS}
                    value={settings.days.map(String)}
                    onValueChange={(picked) => {
                        if (picked.length > 0) {
                            set(
                                "week.days",
                                picked.map(Number).sort((a, b) => a - b)
                            );
                        }
                    }}
                />
            </Setting>
            <Setting
                name="week"
                label="Hours of an item with no estimate"
                detail="An item that has an estimate takes that many hours."
            >
                <select
                    aria-label="Hours of an item with no estimate"
                    className={CONTROL_CLASS}
                    value={settings.defaultHours}
                    onChange={(event) => set("week.defaultHours", Number(event.currentTarget.value))}
                >
                    {[...new Set([...HOUR_CHOICES, settings.defaultHours])]
                        .sort((a, b) => a - b)
                        .map((hours) => (
                            <option key={hours} value={hours}>
                                {hours} h
                            </option>
                        ))}
                </select>
            </Setting>
            <Setting name="week" label="Keep free" detail="The share of each day that no item is planned into.">
                <NumberField
                    label="Share of each day that stays free"
                    value={settings.keepFree}
                    min={WEEK_LIMITS.keepFree.min}
                    max={WEEK_LIMITS.keepFree.max}
                    unit="percent"
                    onCommit={(v) => set("week.keepFree", v)}
                />
            </Setting>
            <Setting
                name="week"
                label="Calendars"
                detail="The calendars whose events count as meetings, by name, with commas between. Empty: all of them."
                wide
            >
                <TextField
                    label="Calendars that count as meetings"
                    value={settings.calendars.join(", ")}
                    onCommit={(text) =>
                        set(
                            "week.calendars",
                            text
                                .split(",")
                                .map((name) => name.trim())
                                .filter((name) => name !== "")
                        )
                    }
                />
            </Setting>
            <InlineError error={write.error} typed={false} />
        </>
    );
}

interface FieldProps {
    label: string;
    value: string;
    onCommit: (value: string) => void;
}

/** Written on Enter or when the field loses focus, never on each key; Escape puts it back. */
function DraftField({ label, value, onCommit, type, className }: FieldProps & { type: string; className: string }) {
    const [draft, setDraft] = useState<string>();
    const commit = () => {
        if (draft !== undefined && draft !== value && (type !== "time" || draft !== "")) {
            onCommit(draft);
        }

        setDraft(undefined);
    };

    return (
        <input
            type={type}
            aria-label={label}
            className={className}
            value={draft ?? value}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onBlur={commit}
            onKeyDown={(event) => {
                if (event.key === "Enter") {
                    commit();
                } else if (event.key === "Escape") {
                    setDraft(undefined);
                }
            }}
        />
    );
}

const ClockField = (props: FieldProps) => <DraftField {...props} type="time" className={CONTROL_CLASS} />;
const TextField = (props: FieldProps) => <DraftField {...props} type="text" className={`${CONTROL_CLASS} w-full`} />;
