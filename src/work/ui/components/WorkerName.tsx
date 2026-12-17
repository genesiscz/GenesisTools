/**
 * One face for a worker, an assignee or a person an item waits for (work UX round 4, point 12). A session shows its
 * title first, then its harness and short id, then its model, with a copy control for the whole id; the whole id, the
 * project and when it was last active are in the tooltip. A session whose title nobody knows reads its harness, then
 * its short id, and nothing is invented: the title comes from the stamp, else from the `sessions` read, else it is not shown. An
 * owner's claim, which the store stamps "web ?", reads "Owner · web" on every face, and its link keeps the stamp.
 */
import { useSessions } from "@app/work/ui/components/pickers/data";
import { faceTooltip, type WorkerFace, type WorkerStampLike, workerFace } from "@app/work/ui/components/worker-face";
import { CopyButton } from "@app/work/ui/features/detail/Outside";
import { WorkerLink } from "@app/work/ui/features/overview/WorkerLink";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { ReactNode } from "react";

export interface WorkerFaceViewProps {
    face: WorkerFace;
    /** The name links to the worker's card on the Workers page. */
    link?: boolean;
    /** A copy control for the whole session id; never inside another link or button. */
    copy?: boolean;
    /** The model after the id. */
    model?: boolean;
    /** A dot when a live place answers for the session. */
    live?: boolean;
    className?: string;
}

/**
 * The line of a session's name (title, harness, short id): one clipped line where a part that does not fit wraps onto
 * the hidden second line whole, the last part first. So the short id gives way, then the harness, and the title stays
 * (cut only when it alone is wider than the place); never "Cl… 3f4e9da4" or "O O…". The whole is in the tooltip.
 */
const NAME_LINE = "inline-flex h-[1lh] min-w-0 flex-wrap items-baseline gap-x-1.5 overflow-clip";

/** A face that is already resolved: the person picker and the Workers page resolve once for a whole list. */
export function WorkerFaceView({
    face,
    link = false,
    copy = false,
    model = false,
    live = false,
    className,
}: WorkerFaceViewProps) {
    const tooltip = faceTooltip(face);

    if (face.kind !== "session") {
        const words = <span className="min-w-0 truncate">{face.text}</span>;
        return (
            <span className={cn("inline-flex min-w-0 max-w-full items-center", className)} title={tooltip}>
                {link ? (
                    <WorkerLink worker={face.label} title={`${tooltip}: what it holds, on the Workers page`}>
                        {words}
                    </WorkerLink>
                ) : (
                    words
                )}
            </span>
        );
    }

    const harness = face.harnessLabel ?? face.harness;
    const name: ReactNode =
        face.title !== null ? (
            <>
                <span className="min-w-0 truncate">{face.title}</span>
                {harness !== null && <span className="flex-none text-muted-foreground">{harness}</span>}
                <span className="flex-none font-mono text-[0.75rem] tabular-nums text-muted-foreground">
                    {face.shortId}
                </span>
            </>
        ) : (
            // No title is known: the harness is the name a person says, the short id tells two of them apart.
            <>
                {harness !== null && <span className="min-w-0 truncate">{harness}</span>}
                <span className="flex-none font-mono text-[0.75rem] tabular-nums text-muted-foreground">
                    {face.shortId}
                </span>
            </>
        );

    return (
        <span
            className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5", className)}
            title={tooltip}
            data-worker-name={face.label}
        >
            {live && face.live === true && (
                <span
                    role="img"
                    aria-label="Live"
                    className="size-1.5 flex-none rounded-full bg-[var(--work-tone-success)]"
                />
            )}
            {link ? (
                <WorkerLink
                    worker={face.label}
                    className={cn(NAME_LINE, "hover:underline")}
                    title={`${tooltip}\n\nOpen its card on the Workers page`}
                >
                    {name}
                </WorkerLink>
            ) : (
                <span className={NAME_LINE}>{name}</span>
            )}
            {/* The model is context: it gives way before any part of the name does (Y-05). */}
            {model && face.model !== null && (
                <span className="min-w-0 shrink-[100] truncate text-muted-foreground">· {face.model}</span>
            )}
            {copy && face.sessionId !== null && (
                <span className="flex-none">
                    <CopyButton text={face.sessionId} label="Copy the session id" />
                </span>
            )}
        </span>
    );
}

export interface WorkerNameProps extends Omit<WorkerFaceViewProps, "face"> {
    /** A worker stamp, the store's label ("claude-code 3f4e9da4", "Owner · web"), a whole session id, or a typed name. */
    who: string | WorkerStampLike;
}

/** Who a value names, by name, everywhere a worker, an assignee or a waited-for person shows. */
export function WorkerName({ who, ...view }: WorkerNameProps) {
    const sessions = useSessions();
    return <WorkerFaceView face={workerFace(who, sessions.data)} {...view} />;
}
