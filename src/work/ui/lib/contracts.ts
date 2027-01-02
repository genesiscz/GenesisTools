/**
 * The props that the routes pass to the feature entry components. The routes own the URL; a feature reads the
 * search it is given and asks for a change through these callbacks.
 */
import type { WorkSearch } from "@app/work/ui/lib/search";
import type { ReactNode } from "react";

export interface WorkViewProps {
    project: string;
    search: WorkSearch;
    /** Changes the URL's search. A key set to undefined leaves the URL. */
    onSearchChange: (patch: Partial<WorkSearch>) => void;
    /** Opens an item's detail where the setting says. */
    onOpenItem: (ref: string) => void;
}

export interface ItemPanelProps {
    /** What its bar starts with on a page of its own: the way back and the path. They say the project and the title. */
    lead?: ReactNode;
    itemRef: string;
    /** Where the panel sits: beside the view, on its own page, or over the view. */
    host: "drawer" | "page" | "modal";
    /** Absent on the page host. */
    onClose?: () => void;
    onOpenItem: (ref: string) => void;
}
