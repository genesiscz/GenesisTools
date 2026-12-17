/**
 * The Times group of the Settings page (round 4, point 13): how a time reads in the lists, on the board and in the
 * detail, and whether it takes a tone (a due day overdue, today or soon, a late start, a stale change or wait).
 */
import { Choice, NumberField, Setting } from "@app/work/ui/features/settings/parts";
import type { WebSettings } from "@app/work/ui/lib/settings";
import { TIME_TEXT_LABEL, TIME_TEXTS } from "@app/work/ui/lib/time-tone";
import { Switch } from "@genesiscz/utils/ui/components/switch";

export function TimeSettings({
    settings,
    write,
}: {
    settings: WebSettings;
    write: (patch: Partial<WebSettings>) => void;
}) {
    const { time } = settings;
    const set = (patch: Partial<WebSettings["time"]>): void => write({ time: { ...time, ...patch } });

    return (
        <>
            <Setting
                name="time.text"
                label="Times read"
                detail="As fits: a due or start day reads as a date, a moment in a list cell as relative (3 h ago), and the detail shows the day and the clock. The exact time is in the tooltip."
            >
                <Choice
                    label="Times read"
                    list={TIME_TEXTS}
                    labels={TIME_TEXT_LABEL}
                    value={time.text}
                    onChange={(text) => set({ text })}
                />
            </Setting>
            <Setting
                name="time.tones"
                label="Colour the times"
                detail="A due day that is overdue, due today or due soon, a start day that passed before the work started, and a change or a wait older than the days below. The plan of a closed item reads quiet. Off, the words (2 d late) stay and only the colour goes."
            >
                <Switch
                    aria-label="Colour the times"
                    checked={time.tones}
                    onCheckedChange={(tones) => set({ tones })}
                />
            </Setting>
            <Setting
                name="time.soonDays"
                label="Due soon"
                detail="A due day this many days ahead, or fewer, is due soon."
            >
                <NumberField
                    label="Days ahead that count as due soon"
                    value={time.soonDays}
                    min={1}
                    max={60}
                    unit="days"
                    onCommit={(soonDays) => set({ soonDays })}
                />
            </Setting>
            <Setting
                name="time.staleDays"
                label="Quiet for too long"
                detail="An open item whose last change, or whose wait for someone, is older than this many days is marked. Stale after, under Grid, counts the days in one state instead."
            >
                <NumberField
                    label="Days before a change or a wait is stale"
                    value={time.staleDays}
                    min={1}
                    max={365}
                    unit="days"
                    onCommit={(staleDays) => set({ staleDays })}
                />
            </Setting>
        </>
    );
}
