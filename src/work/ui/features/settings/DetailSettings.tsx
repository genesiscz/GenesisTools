/** The rows of the item detail on the settings page: the times of its activity, and the widths its grips keep. */
import { Choice, Setting } from "@app/work/ui/features/settings/parts";
import { useWorkSettings, type WebSettings } from "@app/work/ui/lib/settings";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { RotateCcw } from "lucide-react";

type ActivityTimeStyle = WebSettings["activityTime"];

const ACTIVITY_TIMES: readonly ActivityTimeStyle[] = ["dayTime", "time", "relative"];

const ACTIVITY_TIME_LABEL: Record<ActivityTimeStyle, string> = {
    dayTime: "Day and time",
    time: "Time only",
    relative: "How long ago today",
};

/** The hosts of an item's detail whose width a grip keeps. */
const DETAIL_HOSTS = ["drawer", "page", "modal"] as const;
type DetailHost = (typeof DETAIL_HOSTS)[number];

const DETAIL_HOST_LABEL: Record<DetailHost, string> = {
    drawer: "Side panel",
    page: "Own page",
    modal: "Dialog",
};

/** What a host keeps, in its unit: "1180 px wide, side column 320 px", or that it has its default. */
function widthWords(width: number | undefined, split: number | undefined): string {
    if (width === undefined && split === undefined) {
        return "Its default width; nothing to reset";
    }

    const whole = width === undefined ? "Default width" : `${width} px wide`;
    return split === undefined ? whole : `${whole}, side column ${split} px`;
}

type CreateClose = WebSettings["createClose"];

const CREATE_CLOSES: readonly CreateClose[] = ["keep", "ask"];

const CREATE_CLOSE_LABEL: Record<CreateClose, string> = {
    keep: "Keep the words",
    ask: "Ask first",
};

export function DetailSettings() {
    const { settings, updateSettings } = useWorkSettings();
    const { drawer, page, modal } = settings.detailWidth;
    const aside = settings.detailAside;
    // Each host's width as its grip left it; Reset drops one host's own values, so it takes its default again.
    const reset = (host: DetailHost): void =>
        updateSettings({
            detailWidth: {
                ...(host === "drawer" || drawer === undefined ? {} : { drawer }),
                ...(host === "page" || page === undefined ? {} : { page }),
                ...(host === "modal" || modal === undefined ? {} : { modal }),
            },
            detailAside: {
                ...(host === "page" || aside.page === undefined ? {} : { page: aside.page }),
                ...(host === "modal" || aside.modal === undefined ? {} : { modal: aside.modal }),
            },
        });

    return (
        <>
            <Setting
                name="activityTime"
                label="Times in the activity"
                detail="A row of an item's activity and of the Activity page shows its day and time (9. 12. 17:48), the time alone under the day's heading (the Activity page has no day headings, so its rows keep their day), or for today's rows how long ago (54 min ago) and the day and time for older ones. The exact time is on hover in each."
            >
                <Choice
                    label="Times in the activity"
                    list={ACTIVITY_TIMES}
                    labels={ACTIVITY_TIME_LABEL}
                    value={settings.activityTime}
                    onChange={(activityTime) => updateSettings({ activityTime })}
                />
            </Setting>
            <Setting
                name="createClose"
                label="Closing a new item"
                detail="What Escape or a click outside does to a New item dialog with typed words: close it and keep the words for the next New, or ask first. Cancel always throws them away."
            >
                <Choice
                    label="Closing a new item"
                    list={CREATE_CLOSES}
                    labels={CREATE_CLOSE_LABEL}
                    value={settings.createClose}
                    onChange={(createClose) => updateSettings({ createClose })}
                />
            </Setting>
            <Setting
                name="detailWidth"
                label="Item widths"
                detail="The width of an item in the side panel, on its own page and in the dialog, and where its two columns meet, as their grips left them. Reset gives one of them its default back; so does a double-click on its grip."
                keywords="resize grip column side panel page dialog"
                wide
            >
                <ul className="m-0 flex max-w-md list-none flex-col gap-1 p-0">
                    {DETAIL_HOSTS.map((host) => {
                        const width = settings.detailWidth[host];
                        const split = host === "drawer" ? undefined : aside[host];
                        const kept = width !== undefined || split !== undefined;

                        return (
                            <li
                                key={host}
                                className="flex items-center gap-3 text-[0.8125rem]"
                                data-detail-width={host}
                            >
                                <span className="w-24 flex-none">{DETAIL_HOST_LABEL[host]}</span>
                                <span className="min-w-0 flex-1 text-muted-foreground tabular-nums">
                                    {widthWords(width, split)}
                                </span>
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    disabled={!kept}
                                    aria-label={`Reset the width of the ${DETAIL_HOST_LABEL[host].toLowerCase()}`}
                                    onClick={() => reset(host)}
                                >
                                    <RotateCcw className="size-3.5" aria-hidden="true" />
                                    Reset
                                </Button>
                            </li>
                        );
                    })}
                </ul>
            </Setting>
        </>
    );
}
