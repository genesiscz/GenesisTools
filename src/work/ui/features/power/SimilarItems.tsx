/**
 * "Similar items" (M3-17): while a title is typed in the create dialog or the spot dialog, the items of the project
 * that share most of its words, so a second report of one thing is caught before it is filed.
 */
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { workQuery } from "@app/work/ui/lib/hooks";
import { stateFace, typeFace } from "@app/work/ui/lib/vocab";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { type ListedRow, listedRows } from "./replies";
import { useOpenItem } from "./run";
import { rankSimilar } from "./similar";

const SETTLE_MS = 300;
const LIST_LIMIT = 2000;

export type SimilarRow = ListedRow;

/** The title after the person stopped typing for a moment. */
function useSettled(value: string): string {
    const [settled, setSettled] = useState(value);

    useEffect(() => {
        const timer = setTimeout(() => setSettled(value), SETTLE_MS);
        return () => clearTimeout(timer);
    }, [value]);

    return settled;
}

export function useSimilar(project: string, title: string, exclude: readonly string[] = []): SimilarRow[] {
    const settled = useSettled(title);
    const rows = useQuery({
        ...workQuery("list", { project, limit: LIST_LIMIT }, { project }),
        enabled: project !== "" && settled.trim().length >= 6,
        staleTime: 30_000,
    });

    return rankSimilar(settled, listedRows(rows.data), { exclude });
}

export function SimilarItems({
    project,
    title,
    exclude,
    action,
}: {
    project: string;
    title: string;
    exclude?: readonly string[];
    /** A button beside each row ("Seen again here"). */
    action?: (row: SimilarRow) => ReactNode;
}) {
    const similar = useSimilar(project, title, exclude);
    const openItem = useOpenItem();

    if (similar.length === 0) {
        return null;
    }

    return (
        <div className="flex flex-col gap-1 rounded-md border border-border/70 bg-muted/30 p-2" data-power-similar="">
            <p className="m-0 text-xs text-muted-foreground">
                {similar.length === 1 ? "A similar item exists:" : `${similar.length} similar items exist:`}
            </p>
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {similar.map((row) => {
                    const Icon = typeFace(row.type).icon;
                    return (
                        <li key={row.ref} className="flex items-center gap-2 text-xs">
                            <Icon aria-hidden="true" className="size-3.5 flex-none text-muted-foreground" />
                            <ItemLink
                                itemRef={row.ref}
                                onOpen={(ref) => openItem(ref, row.project)}
                                className="work-link min-w-0 flex-1 truncate text-left"
                                title={`Open ${row.title}`}
                            >
                                {row.title}
                            </ItemLink>
                            <span className="flex-none text-muted-foreground">{stateFace(row.state).label}</span>
                            <span className="work-ref flex-none">{row.ref}</span>
                            {action?.(row)}
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}
