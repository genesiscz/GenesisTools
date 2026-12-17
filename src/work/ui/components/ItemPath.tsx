/**
 * Where an item hangs (W-13): its plan parents from the top down, with its project first where a list mixes projects
 * ("atlas-web / Checkout redesign / Address step"). One function finds the steps and one component draws them, so the
 * search result, the list row, the board card and the board's swimlanes all name the same parents. Two looks:
 * - "line": one quiet line after a title (a list row, a board card). It holds no link (the row or the card around it
 *   is the link) and gives way first: it takes the room its host leaves, and a part that does not fit drops whole, the
 *   farthest parent first, so the nearest parent stays longest and no part is cut to "Chec…" (X-03). The whole path is
 *   in its tooltip and read to a screen reader.
 * - "links": a line of its own under a title (a search result): each part is a link to what it names.
 */
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { type PathStep, pathWords } from "@app/work/ui/components/item-path";
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { Fragment } from "react";

interface ItemPathBase {
    /** The project, first in the path; absent where the place already names it. */
    project?: string;
    steps: readonly PathStep[];
    className?: string;
}

export type ItemPathProps =
    | (ItemPathBase & { variant?: "line" })
    | (ItemPathBase & { variant: "links"; onOpen: (ref: string) => void });

export function ItemPath(props: ItemPathProps) {
    const { project, steps, className } = props;

    if (project === undefined && steps.length === 0) {
        return null;
    }

    const whole = pathWords(project, steps);

    if (props.variant !== "links") {
        // The nearest parent first in the markup: the line is a reversed row (styles.css, "work-path-line"), so it reads
        // from the top down on screen and wraps the far parents onto its hidden second line first.
        const topFirst = [
            ...(project === undefined ? [] : [{ key: `project:${project}`, words: project, project: true }]),
            ...steps.map((step) => ({ key: step.ref, words: step.title, project: false })),
        ];
        const nearestFirst = topFirst.reverse();

        return (
            <span className={cn("work-path-line", className)} title={`In ${whole}`} data-item-path="line">
                <span className="sr-only">In {whole}</span>
                {nearestFirst.map((part, at) => (
                    <span key={part.key} aria-hidden="true" className="work-path-part">
                        {part.project && <LabelIcon kind="project" value={part.words} className="size-3 flex-none" />}
                        {at === 0 ? part.words : `${part.words} /`}
                    </span>
                ))}
            </span>
        );
    }

    return (
        <nav
            aria-label="Where it sits"
            title={whole}
            className={cn("flex min-w-0 items-center gap-1 text-xs text-muted-foreground", className)}
            data-item-path="links"
        >
            {project !== undefined && (
                <Link
                    to="/p/$project"
                    params={{ project }}
                    className="inline-flex min-w-0 flex-none items-center gap-1 hover:text-foreground hover:underline"
                >
                    <LabelIcon kind="project" value={project} className="size-3" />
                    <span className="truncate">{project}</span>
                </Link>
            )}
            {steps.map((step, at) => (
                <Fragment key={step.ref}>
                    {(at > 0 || project !== undefined) && (
                        <span aria-hidden="true" className="flex-none">
                            /
                        </span>
                    )}
                    <ItemLink
                        itemRef={step.ref}
                        onOpen={props.onOpen}
                        className="min-w-0 truncate hover:text-foreground hover:underline"
                        data-peek-ref={step.ref}
                    >
                        {step.title}
                    </ItemLink>
                </Fragment>
            ))}
        </nav>
    );
}
