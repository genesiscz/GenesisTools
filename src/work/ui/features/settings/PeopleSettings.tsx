/**
 * The "People and workers" group of the settings page (work UX round 4, points 6 and 12): which agent sessions the
 * person pickers offer, and what the Workers page shows when its address names no filter.
 */
import { Choice, Setting } from "@app/work/ui/features/settings/parts";
import { useWorkSettings } from "@app/work/ui/lib/settings";

const SESSION_HOURS = ["4", "12", "24", "72", "168"] as const;
const HOURS_LABEL: Record<(typeof SESSION_HOURS)[number], string> = {
    "4": "4 hours",
    "12": "12 hours",
    "24": "A day",
    "72": "3 days",
    "168": "A week",
};
const WORKERS_SHOW = ["all", "live"] as const;
const WORKERS_SHOW_LABEL: Record<(typeof WORKERS_SHOW)[number], string> = {
    all: "Every worker",
    live: "Live sessions",
};

export function PeopleSettings() {
    const { settings, updateSettings } = useWorkSettings();
    const people = settings.people;

    return (
        <>
            <Setting
                name="people.sessionHours"
                label="Sessions the pickers offer"
                detail="A session active this recently shows in the person pickers by name, live ones first, and is asked whether it still runs. An older session shows only where an item names it."
            >
                <Choice
                    label="Sessions the pickers offer"
                    list={SESSION_HOURS}
                    labels={HOURS_LABEL}
                    value={SESSION_HOURS.find((hours) => Number(hours) === people.sessionHours)}
                    onChange={(hours) => updateSettings({ people: { ...people, sessionHours: Number(hours) } })}
                />
            </Setting>
            <Setting
                name="people.workersShow"
                label="Workers page opens with"
                detail="Every worker that holds an item, or only the live sessions. A worker link always opens every state of its worker."
            >
                <Choice
                    label="Workers page opens with"
                    list={WORKERS_SHOW}
                    labels={WORKERS_SHOW_LABEL}
                    value={people.workersShow}
                    onChange={(workersShow) => updateSettings({ people: { ...people, workersShow } })}
                />
            </Setting>
        </>
    );
}
