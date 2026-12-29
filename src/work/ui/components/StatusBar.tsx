/**
 * The bar at the bottom of the shell (D26): on the left the last write of this tab with its time and the selection
 * count, on the right the tracker sync of the project and the connection mark. A write that was not saved also shows
 * in a toast. The "statusBar" setting turns the bar off (the mark then stays in the top bar, and a refusal still
 * shows its toast) or adds the next keys.
 */
import { ConnectionMark } from "@app/work/ui/components/ConnectionMark";
import { onWorkCall } from "@app/work/ui/lib/api";
import { useCan } from "@app/work/ui/lib/can";
import { workQuery } from "@app/work/ui/lib/hooks";
import { keyHint, type WorkKeyId } from "@app/work/ui/lib/keys";
import { type LastAction, lastActionOf } from "@app/work/ui/lib/last-action";
import { useLiveDetail } from "@app/work/ui/lib/live";
import { decodedSegment } from "@app/work/ui/lib/search";
import { useSelection } from "@app/work/ui/lib/selection";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";

/** The project in the address; undefined on a page with none. */
function projectOf(pathname: string): string | undefined {
    const segment = /^\/p\/([^/]+)/.exec(pathname)?.[1];
    return segment === undefined ? undefined : decodedSegment(segment);
}

/** The keys the bar names with statusBar "hints", with a short word for each. */
const HINTS: ReadonlyArray<{ id: WorkKeyId; word: string }> = [
    { id: "next", word: "next" },
    { id: "set-state", word: "state" },
    { id: "assign", word: "worker" },
    { id: "palette-mod", word: "commands" },
];

export function StatusBar(): ReactNode {
    const project = useRouterState({ select: (state) => projectOf(state.location.pathname) });
    const live = useLiveDetail().status;
    const { settings } = useWorkSettings(project);
    const shown = settings.statusBar !== "off";
    const selected = useSelection().size;
    const [last, setLast] = useState<LastAction>();

    // It listens with the bar off too: the toast of a refusal stays, and the bar shows the latest write when it returns.
    useEffect(
        () =>
            onWorkCall((call) => {
                const action = lastActionOf(call);

                if (action === undefined) {
                    return;
                }

                setLast(action);

                if (!action.ok) {
                    toast.error(action.text, { description: action.reason });
                }
            }),
        []
    );

    if (!shown) {
        return null;
    }

    return (
        <footer
            data-status-bar=""
            aria-label="Status"
            className="sticky bottom-0 z-10 flex h-7 flex-none items-center gap-3 border-t border-border bg-background px-[var(--work-pad-x)] text-[0.6875rem] text-muted-foreground"
        >
            <span
                role="status"
                className={cn("min-w-0 truncate", last !== undefined && !last.ok && "work-tone-danger")}
                title={last?.reason ?? last?.text}
                data-last-action=""
            >
                {last?.text}
                {last?.reason !== undefined && `. ${last.reason}`}
            </span>
            {selected > 0 && (
                <span className="flex-none" data-selected-count="">
                    {selected} selected
                </span>
            )}
            {settings.statusBar === "hints" && (
                <span className="hidden flex-none items-center gap-2 md:flex" data-key-hints="">
                    {HINTS.map(({ id, word }) => (
                        <span key={id}>
                            <kbd className="font-mono">{keyHint(id)}</kbd> {word}
                        </span>
                    ))}
                </span>
            )}
            <span className="ml-auto flex flex-none items-center gap-3">
                {project !== undefined && <TrackerState project={project} />}
                <ConnectionMark status={live} />
            </span>
        </footer>
    );
}

/**
 * Whether the project syncs with its tracker, with the connector's own status in the tooltip, and how many paired items
 * wait to be sent (read again after every write, like every read).
 */
function TrackerState({ project }: { project: string }) {
    const canShow = useCan({ method: "connectorShow" });
    const tracker = useQuery({
        ...workQuery("connectorShow", { connector: "tracker", project }),
        enabled: canShow,
    });

    if (tracker.data === undefined) {
        return null;
    }

    return (
        <span title={tracker.data.status} data-tracker-sync="">
            Tracker sync {tracker.data.enabled ? "on" : "off"}
            {(tracker.data.waiting ?? 0) > 0 && ` · ${tracker.data.waiting} to send`}
        </span>
    );
}
