/**
 * A worker's name as a link to its card on the Workers page (M3-11): the grid cell, the board card and the detail
 * name a worker, and a click shows what else it holds. The page opens filtered to that worker by "Who" (the address
 * parameter `actor` the Activity page also takes), with every state shown and the filter as a chip that clears it.
 */
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

/** The anchor of a worker's card on /workers: the label the store gives, in letters, digits and dashes. */
export function workerAnchor(worker: string): string {
    return `worker-${worker
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")}`;
}

export function WorkerLink({
    worker,
    children,
    className,
    title,
}: {
    /** The store's worker label ("claude-code 3f4e9da4", "Owner · web"). */
    worker: string;
    children: ReactNode;
    className?: string;
    title?: string;
}) {
    return (
        <Link
            to="/workers"
            search={{ actor: worker, show: "all" }}
            className={className ?? "min-w-0 truncate hover:underline"}
            title={title ?? `What ${worker} holds, on the Workers page`}
            data-worker-link={worker}
            // A row or a card under the link opens its item on a click; this click is the link's alone.
            onClick={(event) => event.stopPropagation()}
        >
            {children}
        </Link>
    );
}
