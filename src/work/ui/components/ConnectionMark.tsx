/**
 * The connection of the dashboard to its server, at the end of the top bar (W-15): a glyph, its word and a tone for
 * each state, so "Connecting" and "Offline" never look as healthy as "Live", also without colour. The tooltip says
 * what the state means for what is on screen.
 */
import { EventTime } from "@app/work/ui/components/EventTime";
import { formatDate } from "@app/work/ui/lib/dates";
import { type LiveStatus, useLiveDetail } from "@app/work/ui/lib/live";
import { type Tone, toneClass } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { CircleDot, LoaderCircle, WifiOff } from "lucide-react";
import { type ComponentType, useEffect, useState } from "react";

interface ConnectionFace {
    label: string;
    tone: Tone;
    icon: ComponentType<{ className?: string }>;
    detail: string;
}

const CONNECTION_FACE: Record<LiveStatus, ConnectionFace> = {
    live: {
        label: "Live",
        tone: "success",
        icon: CircleDot,
        detail: "Connected: changes from other tabs, agent sessions and the CLI show here as they land.",
    },
    connecting: {
        label: "Connecting",
        tone: "warn",
        icon: LoaderCircle,
        detail: "The dashboard server does not answer yet, so what you see may be old. It keeps trying.",
    },
    offline: {
        label: "Offline",
        tone: "danger",
        icon: WifiOff,
        detail: "The dashboard server cannot be reached: what you see may be old, and a change is not saved until it is back. Retry now connects again at once; if it stays offline, start the dashboard server again.",
    },
};

export function ConnectionMark({ status }: { status: LiveStatus }) {
    const face = CONNECTION_FACE[status];
    const Icon = face.icon;
    const detail = useLiveDetail();
    const [trying, setTrying] = useState(false);
    // A retry is over when the state or the count of failed tries moves.
    useEffect(() => setTrying(false), [status, detail.failures]);
    const since =
        status === "offline" && detail.downSince !== null ? new Date(detail.downSince).toISOString() : undefined;
    const tip =
        since === undefined
            ? face.detail
            : `${face.detail}\nNot reachable since ${formatDate(since, "dayTime")}${
                  detail.failures > 0 ? `, ${detail.failures} ${detail.failures === 1 ? "try" : "tries"} in a row` : ""
              }.`;

    return (
        <span className="flex flex-none items-center gap-2 text-[0.6875rem]">
            <span
                role="status"
                className={cn("flex items-center gap-1.5", toneClass(face.tone))}
                title={tip}
                data-live={status}
            >
                <Icon
                    aria-hidden="true"
                    className={cn("size-3", status === "connecting" && "animate-spin motion-reduce:animate-none")}
                />
                <span>{face.label}</span>
                {since !== undefined && <EventTime at={since} label="Not reachable since" prefix="since" room="row" />}
            </span>
            {detail.newBuild && status === "live" && (
                <button
                    type="button"
                    className="work-link"
                    title="This tab runs an older version of the dashboard. A reload brings the new one; the address keeps your place."
                    onClick={() => window.location.reload()}
                    data-live-new-build=""
                >
                    New version: reload
                </button>
            )}
            {status === "offline" && (
                <button
                    type="button"
                    className="work-link"
                    aria-disabled={trying || undefined}
                    title="Connect to the dashboard server again now"
                    onClick={() => {
                        if (!trying) {
                            setTrying(true);
                            detail.retry();
                        }
                    }}
                    data-live-retry=""
                >
                    {trying ? "Trying…" : "Retry now"}
                </button>
            )}
        </span>
    );
}
